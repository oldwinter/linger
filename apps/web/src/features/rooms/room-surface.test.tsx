import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { roomSurfaceMessages } from "./room-surface.messages";
import { roomListMessages } from "./room-list.messages";
// These component tests control panel data readiness. Load the real module
// before their assertions; production E2E covers delayed panel code loading.
import "./task-sidebar/room-task-sidebar";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { act, useEffect } from "react";
import { createMemoryRouter, Outlet, useLocation } from "react-router";
import { RouterProvider } from "react-router/dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { defineGlobalProperty } from "@/test/global-properties";
import {
  acceptRoomMessages,
  acceptTenantAgentUpdates,
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { seedRoomUpload } from "@/test/document-scenarios";
import type { RoomRealtimeStatus } from "@/features/teamhub/event-transport";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
  type TestRouteRequest,
} from "@/test/teamhub-test-server";
import {
  type TeamHubRuntime,
  TeamHubRuntimeProvider,
} from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import { chatMessages } from "./chat/chat.messages";

import type { SearchRoomScope } from "@/features/search/room-search-scope";

import { RoomChat } from "./chat/room-chat";
import { HandOffPage } from "./hand-off-page";
import { InterfaceContext } from "./interface-mode/workspace-context";
import {
  roomDocumentsQueryOptions,
  roomMembersQueryOptions,
  roomMessagesInfiniteQueryOptions,
  roomQueryOptions,
  teamHubIdentityQueryOptions,
  tenantActorsQueryOptions,
} from "./room-queries";
import { useRoomOutletContext } from "./room-connectivity";
import { RoomSurface } from "./room-surface";
import { mockRoomHeaderWidth, seedPanelTabs } from "./room-surface.fixtures";

import {
  setRoomRealtimeSyncForTest,
  type RoomRealtimeSyncProps,
} from "./chat/room-realtime-sync";
import { closePanelTab, openPanelTab } from "./task-sidebar/panel-tab-store";
import { panelTabKey } from "./task-sidebar/panel-tab-types";

const realtimeFixture: {
  status: RoomRealtimeStatus;
  onMessageCreated?: (message: TeamHubMessage) => void;
  onTeamMdPublished?: () => void;
} = {
  status: "connected",
};

function MockRoomRealtimeSync({
  onMessageCreated,
  onStatusChange,
  onTeamMdPublished,
}: RoomRealtimeSyncProps) {
  useEffect(() => onStatusChange?.(realtimeFixture.status), [onStatusChange]);
  useEffect(() => {
    realtimeFixture.onMessageCreated = onMessageCreated;
  }, [onMessageCreated]);
  useEffect(() => {
    realtimeFixture.onTeamMdPublished = onTeamMdPublished;
  }, [onTeamMdPublished]);
  return realtimeFixture.status === "connected" ? null : (
    <div role="status">Room connection status</div>
  );
}

describe("RoomSurface command availability", () => {
  beforeEach(() => {
    setRoomRealtimeSyncForTest((props) => <MockRoomRealtimeSync {...props} />);
    realtimeFixture.status = "connected";
    realtimeFixture.onMessageCreated = undefined;
    realtimeFixture.onTeamMdPublished = undefined;
    const store = new Map<string, string>();
    defineGlobalProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        get length() {
          return store.size;
        },
        clear() {
          store.clear();
        },
        getItem(key: string) {
          return store.get(key) ?? null;
        },
        key(index: number) {
          return [...store.keys()][index] ?? null;
        },
        removeItem(key: string) {
          store.delete(key);
        },
        setItem(key: string, value: string) {
          store.set(key, value);
        },
      } satisfies Storage,
    });
  });

  it("opens Room-scoped search from the header", async () => {
    const openRoomSearch = vi.fn();
    await renderRoomSurface(
      "room-all",
      "",
      surfaceRuntime(),
      <div />,
      openRoomSearch,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Search this Room" }),
    );
    expect(openRoomSearch).toHaveBeenCalledWith(
      expect.objectContaining({ id: "room-all" }),
    );
  });

  it("keeps Room commands available in the compact header menu", async () => {
    const geometry = mockRoomHeaderWidth(390);
    const openRoomSearch = vi.fn();
    try {
      const router = await renderRoomSurface(
        "room-all",
        "",
        surfaceRuntime(),
        <div />,
        openRoomSearch,
      );
      const header = await screen.findByRole("banner");
      expect(
        within(header).getByRole("button", { name: "Open Room navigation" }),
      ).toBeEnabled();
      expect(
        within(header).getByRole("heading", { name: "all" }),
      ).toBeInTheDocument();
      expect(
        within(header).queryByRole("link", { name: "Add a document" }),
      ).not.toBeInTheDocument();
      fireEvent.click(
        within(header).getByRole("button", {
          name: translate(roomListMessages.moreActions, { name: "all" }),
        }),
      );
      for (const name of [
        /^Search this Room/,
        /^Hand off/,
        translate(roomSurfaceMessages.copyRoomLink),
        "Do not disturb",
        "Who can manage",
        "Step out",
        /^Archive this Room/,
        "Delete this Room…",
      ]) {
        expect(screen.getByRole("menuitem", { name })).toBeEnabled();
      }
      // Wave 2: right-sidebar toggle is already beside "...", so never duplicated when closed.
      expect(
        screen.queryByRole("menuitem", { name: "Open right workspace" }),
      ).toBeNull();
      // Wave 2: retired right-sidebar duplicates stay out of header overflow.
      for (const retired of [
        "Add a document",
        "How work moves",
        "Automations",
        "Open task sidebar",
      ]) {
        expect(screen.queryByRole("menuitem", { name: retired })).toBeNull();
      }
      fireEvent.click(
        screen.getByRole("menuitem", { name: /^Search this Room/ }),
      );
      expect(openRoomSearch).toHaveBeenCalledWith({
        id: "room-all",
        name: "all",
      });
      fireEvent.click(
        within(header).getByRole("button", { name: "Show sidebar" }),
      );
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-all/chat",
      );
      expect(
        await screen.findByRole("complementary", { name: "Panel sidebar" }),
      ).toBeVisible();
      // Once the right workspace is open, Collapse right workspace is offered in "...".
      fireEvent.click(
        within(header).getByRole("button", {
          name: translate(roomListMessages.moreActions, { name: "all" }),
        }),
      );
      expect(
        screen.getByRole("menuitem", { name: "Collapse right workspace" }),
      ).toBeEnabled();
    } finally {
      geometry.mockRestore();
    }
  });

  it("keeps Search this Room visible at 700px without duplicating it inside More actions", async () => {
    const mediumGeometry = mockRoomHeaderWidth(700);
    const openRoomSearch = vi.fn();
    try {
      await renderRoomSurface(
        "room-all",
        "",
        surfaceRuntime(),
        <div />,
        openRoomSearch,
      );
      const header = await screen.findByRole("banner");
      expect(
        within(header).getByRole("button", { name: "Search this Room" }),
      ).toBeVisible();
      fireEvent.click(
        within(header).getByRole("button", {
          name: translate(roomListMessages.moreActions, { name: "all" }),
        }),
      );
      expect(
        screen.queryByRole("menuitem", { name: /^Search this Room/ }),
      ).toBeNull();
    } finally {
      mediumGeometry.mockRestore();
    }
  });

  it("folds Search this Room into More actions below 640px", async () => {
    const narrowGeometry = mockRoomHeaderWidth(639);
    try {
      await renderRoomSurface();
      const header = await screen.findByRole("banner");
      expect(
        within(header).queryByRole("button", { name: "Search this Room" }),
      ).not.toBeInTheDocument();
    } finally {
      narrowGeometry.mockRestore();
    }
  });

  it("houses Watch and Steer inside the overflow menu on compact headers while enforcing the 3+1 right control cap", async () => {
    const geometry = mockRoomHeaderWidth(320);
    try {
      const runtime = surfaceRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
        failed_room_ids: [],
        running_room_ids: ["room-all"],
      }));
      await renderRoomSurface("room-all", "", runtime);
      const header = await screen.findByRole("banner");
      await screen.findByTestId("room-header-task-sidebar-toggle");
      const rightControls = within(header).getByTestId(
        "room-header-right-controls",
      );
      expect(
        within(rightControls).getAllByRole("button").length,
      ).toBeLessThanOrEqual(4);
      expect(
        within(header).queryByRole("button", { name: "Search this Room" }),
      ).not.toBeInTheDocument();
      fireEvent.click(
        within(header).getByRole("button", {
          name: translate(roomListMessages.moreActions, { name: "all" }),
        }),
      );
      expect(
        screen.getByRole("menuitem", { name: "Watch the work" }),
      ).toBeEnabled();
      expect(
        screen.getByRole("menuitem", { name: /^Steer this run/ }),
      ).toBeEnabled();
    } finally {
      geometry.mockRestore();
    }
  });

  it("opens deleted-Agent Room deletion from the compact menu", async () => {
    const geometry = mockRoomHeaderWidth(320);
    try {
      const runtime = surfaceRuntime();
      const room = await teamHubData(
        runtime.client.api.GET("/v0/rooms/{roomId}", {
          params: { path: { roomId: "room-dm-codex" } },
        }),
      );
      runtime.server.on("GET", "/v0/rooms/{roomId}", () => ({
        ...room,
        direct_peer_active: false,
      }));
      await renderRoomSurface(room.id, "", runtime);
      const header = await screen.findByRole("banner");
      expect(
        within(header).queryByRole("button", { name: "Delete Room" }),
      ).not.toBeInTheDocument();
      fireEvent.click(
        within(header).getByRole("button", {
          name: translate(roomListMessages.moreActions, { name: "Codex" }),
        }),
      );
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Delete this Room…" }),
      );
      expect(
        await screen.findByRole("dialog", { name: "Delete Room" }),
      ).toBeVisible();
    } finally {
      geometry.mockRestore();
    }
  });

  it("opens Room-scoped search from the keyboard and keeps the browser find bar closed", async () => {
    const openRoomSearch = vi.fn();
    await renderRoomSurface(
      "room-all",
      "",
      surfaceRuntime(),
      <div />,
      openRoomSearch,
    );

    await screen.findByRole("main", { name: "Room all" });

    // fireEvent reports whether the event was left default-prevented.
    expect(fireEvent.keyDown(window, { key: "f", ctrlKey: true })).toBe(false);
    expect(openRoomSearch).toHaveBeenCalledExactlyOnceWith({
      id: "room-all",
      name: "all",
    });

    openRoomSearch.mockClear();
    expect(fireEvent.keyDown(window, { key: "f", metaKey: true })).toBe(false);
    expect(openRoomSearch).toHaveBeenCalledTimes(1);
  });

  it("leaves Cmd/Ctrl+F to the field the person is typing in", async () => {
    const openRoomSearch = vi.fn();
    await renderRoomSurface(
      "room-all",
      "",
      surfaceRuntime(),
      <div />,
      openRoomSearch,
    );
    const field = document.createElement("input");
    document.body.append(field);
    await screen.findByRole("main", { name: "Room all" });
    try {
      expect(fireEvent.keyDown(field, { key: "f", ctrlKey: true })).toBe(true);
      expect(openRoomSearch).not.toHaveBeenCalled();
    } finally {
      field.remove();
    }
  });

  it("keeps Cmd/Ctrl+F during an IME composition", async () => {
    const openRoomSearch = vi.fn();
    await renderRoomSurface(
      "room-all",
      "",
      surfaceRuntime(),
      <div />,
      openRoomSearch,
    );

    await screen.findByRole("main", { name: "Room all" });

    expect(
      fireEvent.keyDown(window, { key: "f", ctrlKey: true, isComposing: true }),
    ).toBe(true);
    expect(openRoomSearch).not.toHaveBeenCalled();
  });

  it("leaves Cmd/Ctrl+F to a handler that already took it", async () => {
    const openRoomSearch = vi.fn();
    await renderRoomSurface(
      "room-all",
      "",
      surfaceRuntime(),
      <div />,
      openRoomSearch,
    );
    const takeKey = (event: KeyboardEvent) => event.preventDefault();
    document.body.addEventListener("keydown", takeKey);
    await screen.findByRole("main", { name: "Room all" });
    try {
      fireEvent.keyDown(document.body, { key: "f", ctrlKey: true });
      expect(openRoomSearch).not.toHaveBeenCalled();
    } finally {
      document.body.removeEventListener("keydown", takeKey);
    }
  });

  it("opens Thread-scoped search without leaving the Room or its Thread", async () => {
    const openRoomSearch = vi.fn();
    seedPanelTabs({
      activeMessageId: "message-2",
      openMessageIds: ["message-2"],
    });
    const router = await renderRoomSurface(
      "room-all",
      "",
      surfaceRuntime(),
      <div />,
      openRoomSearch,
    );

    const sidebar = await openPanelLauncher();
    fireEvent.click(
      await within(sidebar).findByRole("button", {
        name: translate(chatMessages.searchThread),
      }),
    );

    expect(openRoomSearch).toHaveBeenCalledWith({
      id: expect.stringMatching(/^room-thread-/u),
      label: expect.stringMatching(
        new RegExp(`^${translate(chatMessages.thread)} · `),
      ),
      name: expect.any(String),
    });
    // Search is an overlay: the Room route and the open Thread stay as they
    // were, so closing search returns to this Thread.
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/rooms/room-all/chat",
    );
    expect(router.state.location.search).toBe("");
    expect(
      within(sidebar).getByRole("heading", { name: "Thread" }),
    ).toBeVisible();
    expect(sidebar).toHaveTextContent("Reviewed the checklist");
  });

  it("shows a closable loading panel and keeps the composer usable while panel data waits", async () => {
    const runtime = surfaceRuntime();
    const documents = await teamHubData(
      runtime.client.api.GET("/v0/rooms/{roomId}/documents", {
        params: { path: { roomId: "room-all" } },
      }),
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    runtime.server.on("GET", "/v0/rooms/{roomId}/documents", async () => {
      await gate;
      return documents;
    });
    const router = await renderRoomSurface(
      "room-all",
      "",
      runtime,
      <RoomChat />,
    );
    try {
      const composer = await screen.findByRole("textbox", {
        name: /^Message Room$/,
      });
      fireEvent.click(
        await screen.findByRole("button", { name: "Show sidebar" }),
      );
      const loading = await screen.findByRole("complementary", {
        name: "Loading panel sidebar",
      });
      expect(loading).toHaveAttribute("data-open", "true");
      expect(loading).toHaveAttribute("aria-busy", "true");
      const fallbackToolbar = loading.querySelector(
        ".panel-sidebar-body > :first-child",
      );
      expect(fallbackToolbar).toHaveClass("h-11", "px-1");
      fireEvent.change(composer, {
        target: { value: "Typing while the panel loads" },
      });
      expect(composer).toHaveValue("Typing while the panel loads");
      fireEvent.click(
        within(loading).getByRole("button", { name: "Hide sidebar" }),
      );
      await waitFor(() =>
        expect(
          screen.queryByRole("complementary", {
            name: "Loading panel sidebar",
          }),
        ).not.toBeInTheDocument(),
      );
      fireEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
      expect(
        await screen.findByRole("complementary", {
          name: "Loading panel sidebar",
        }),
      ).toBeVisible();
      release();
      const panel = await screen.findByRole("complementary", {
        name: "Panel sidebar",
      });
      expect(panel).toHaveAttribute("data-open", "true");
      expect(composer).toHaveValue("Typing while the panel loads");
    } finally {
      release();
      router.dispose();
    }
  });

  it("keeps Room settings available while Room SSE reconnects", async () => {
    realtimeFixture.status = "reconnecting";

    await renderRoomSurface();

    fireEvent.click(
      await screen.findByRole("button", {
        name: new RegExp(
          `^${translate(roomSurfaceMessages.openDetails, { name: ".*" })}$`,
        ),
      }),
    );
    // Renaming in place is what proves the panel is still usable.
    fireEvent.click(await screen.findByRole("button", { name: /^Rename / }));
    const name = screen.getByRole("textbox", { name: "Name" });
    expect(name).toBeEnabled();
    fireEvent.change(name, { target: { value: "Reconnected Room" } });
    expect(name).toHaveValue("Reconnected Room");
  });

  it("keeps transient Room connection state inside the header layout", async () => {
    realtimeFixture.status = "reconnecting";

    await renderRoomSurface();

    const status = await screen.findByRole("status");
    expect(status.closest("header")).toBeInTheDocument();
  });

  it("keeps the Chat header fade and action order", async () => {
    await renderRoomSurface();
    const header = await screen.findByRole("banner");

    expect(header).toHaveClass("room-header--chat");
    expect(
      within(header).queryByRole("link", { name: "Chat" }),
    ).not.toBeInTheDocument();
    expect(
      within(header).queryByRole("link", { name: "Files" }),
    ).not.toBeInTheDocument();
    expect(
      within(header).queryByRole("navigation", { name: "Room views" }),
    ).not.toBeInTheDocument();
    expect(
      within(header).queryByRole("button", { name: "Open Room members" }),
    ).not.toBeInTheDocument();
    expect(
      within(header).queryByRole("button", { name: "Room settings" }),
    ).not.toBeInTheDocument();
    const settings = within(header).getByRole("button", {
      name: translate(roomSurfaceMessages.openDetails, { name: "all" }),
    });
    expect(
      within(header).queryByRole("link", { name: "Hand off" }),
    ).not.toBeInTheDocument();
    const sidebar = within(header).getByRole("button", {
      name: "Show sidebar",
    });
    expect(sidebar.querySelector("svg")).not.toBeNull();
    expect(settings.compareDocumentPosition(sidebar)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("opens Who can manage in the right-side panel without unmounting chat", async () => {
    const router = await renderRoomSurface();
    const header = await screen.findByRole("banner");
    fireEvent.click(
      within(header).getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "all" }),
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Who can manage" }),
    );
    expect(
      await screen.findByRole("tab", { name: "Room settings" }),
    ).toBeVisible();
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/rooms/room-all/chat",
    );
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(
      await screen.findByRole("link", { name: "Who can manage" }),
    ).toHaveAttribute("href", "/t/tenant-northstar/rooms/room-all/who-manages");
  });

  it.each([
    [/^Hand off/, "hand-off"],
    ["Step out", "step-out"],
  ])("opens %s from the Room actions menu", async (label, path) => {
    const router = await renderRoomSurface();
    const header = await screen.findByRole("banner");
    fireEvent.click(
      within(header).getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "all" }),
      }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: label }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        `/t/tenant-northstar/rooms/room-all/${path}`,
      ),
    );
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("keeps the overflow actions keyboard reachable and returns focus on Escape", async () => {
    await renderRoomSurface();
    const more = await screen.findByRole("button", {
      name: translate(roomListMessages.moreActions, { name: "all" }),
    });
    more.focus();
    fireEvent.click(more);
    const handOff = await screen.findByRole("menuitem", {
      name: /^Hand off/,
    });
    await waitFor(() => expect(handOff).toHaveFocus());
    fireEvent.keyDown(handOff, { key: "ArrowDown" });
    const copyLink = screen.getByRole("menuitem", {
      name: translate(roomSurfaceMessages.copyRoomLink),
    });
    expect(copyLink).toHaveFocus();
    fireEvent.keyDown(copyLink, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(more).toHaveFocus();
  });

  it("offers Watch and Steer inside the overflow menu only while this Room is working", async () => {
    const runtime = surfaceRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
      failed_room_ids: [],
      running_room_ids: ["room-all"],
    }));
    const router = await renderRoomSurface("room-all", "", runtime);
    await screen.findByTestId("room-header-task-sidebar-toggle");
    expect(screen.queryByRole("link", { name: "Watch the work" })).toBeNull();
    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "all" }),
      }),
    );
    expect(
      await screen.findByRole("menuitem", { name: "Watch the work" }),
    ).toBeEnabled();
    const steerItem = await screen.findByRole("menuitem", {
      name: /^Steer this run/,
    });
    expect(steerItem.querySelector("kbd")).toHaveTextContent(
      /⌘⇧↵|Ctrl Shift ↵/,
    );
    fireEvent.click(steerItem);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-all/steer",
      ),
    );
  });

  it("converges direct Agent overflow menu to 3 non-duplicated sectioned items, keeps Copy link before lifecycle, and enforces <= 4 top-level header right controls", async () => {
    await renderRoomSurface("room-dm-codex");
    const rightControls = await screen.findByTestId(
      "room-header-right-controls",
    );
    const visibleTopLevelControls = Array.from(rightControls.children).filter(
      (child) =>
        child.tagName === "BUTTON" ||
        child.getAttribute("data-testid") === "side-chat-split-button" ||
        child.querySelector(":scope > button") !== null,
    );
    expect(visibleTopLevelControls.length).toBeLessThanOrEqual(4);
    fireEvent.click(
      await screen.findByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "Codex" }),
      }),
    );
    const menu = screen.getByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "Codex" }),
    });
    expect(
      within(menu).getByRole("group", { name: "This conversation" }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("group", { name: "Notifications & view" }),
    ).toBeVisible();
    expect(within(menu).queryByRole("group", { name: "Lifecycle" })).toBeNull();
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(3);
    expect(screen.queryByRole("link", { name: "Watch the work" })).toBeNull();
    expect(
      screen.queryByRole("menuitem", { name: /^Steer this run/ }),
    ).toBeNull();
    expect(
      screen.queryByRole("menuitem", { name: "Add a document" }),
    ).toBeNull();
    expect(
      screen.queryByRole("menuitem", { name: "How work moves" }),
    ).toBeNull();
    expect(
      screen.queryByRole("menuitem", { name: "Who can manage" }),
    ).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Automations" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Step out" })).toBeNull();
    expect(
      screen.queryByRole("menuitem", { name: /Archive this assistant/ }),
    ).toBeNull();
    expect(screen.getByRole("menuitem", { name: /^Hand off/ })).toBeVisible();
    expect(
      screen.getByRole("menuitem", {
        name: translate(roomSurfaceMessages.copyRoomLink),
      }),
    ).toBeVisible();

    // Open Do not disturb submenu inside Notifications & view.
    const dndItem = within(menu).getByRole("menuitem", {
      name: "Do not disturb",
    });
    fireEvent.keyDown(dndItem, { key: "ArrowRight" });
    expect(
      await screen.findByRole("menuitem", {
        name: /Do not disturb for 1 hour/,
      }),
    ).toBeVisible();
    fireEvent.keyDown(menu, { key: "Escape" });

    // Agent entity actions live on the topbar left identity capsule.
    fireEvent.click(screen.getByTestId("room-header-identity-menu-trigger"));
    const identityMenu = screen.getByRole("menu", {
      name: "Assistant actions for Codex",
    });
    expect(
      within(identityMenu).getByRole("menuitem", {
        name: /Adjust assistant settings…/,
      }),
    ).toBeVisible();
    expect(
      within(identityMenu).getByRole("menuitem", {
        name: /Archive this assistant…/,
      }),
    ).toHaveAttribute("data-voice-risk", "never");
    expect(
      within(identityMenu).getByRole("menuitem", {
        name: "Delete this assistant…",
      }),
    ).toHaveAttribute("data-voice-risk", "never");
  });

  it("opens Group Room Automations from the right workspace sidebar instead of the overflow menu", async () => {
    const runtime = surfaceRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
      items: [],
      page: { has_more: false },
    }));
    await renderRoomSurface("room-all", "", runtime);
    const header = await screen.findByRole("banner");
    fireEvent.click(
      within(header).getByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "all" }),
      }),
    );
    expect(screen.queryByRole("menuitem", { name: "Automations" })).toBeNull();
    expect(
      screen.queryByRole("menuitem", { name: "Open right workspace" }),
    ).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.click(
      within(header).getByRole("button", { name: "Show sidebar" }),
    );
    const sidebar = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    fireEvent.click(
      await within(sidebar).findByRole("button", { name: /Automations/ }),
    );
    expect(
      await within(sidebar).findByRole("tab", { name: "Automations" }),
    ).toBeVisible();
    expect(
      await within(sidebar).findByText("No automations in this room yet."),
    ).toBeVisible();
  });

  it("keeps long Room titles inside the Room column when the panel opens", async () => {
    await renderRoomSurface();

    const header = await screen.findByRole("banner");
    fireEvent.click(
      within(header).getByRole("button", { name: "Show sidebar" }),
    );
    expect(
      within(header).queryByRole("button", { name: "Show sidebar" }),
    ).not.toBeInTheDocument();

    const title = within(header).getByRole("heading", { name: "all" });
    const titleRegion = title.parentElement;
    const actions = header.querySelector(
      "[data-panel-trigger-slot]",
    )?.parentElement;

    expect(header).toHaveClass("grid-cols-[auto_minmax(0,1fr)_auto]");
    expect(titleRegion).toHaveClass("min-w-0");
    expect(titleRegion).toHaveClass("max-w-full");
    expect(titleRegion).not.toHaveClass("md:shrink-0");
    expect(title).toHaveClass("truncate");
    expect(actions).toHaveClass("shrink-0");
  });

  it("keeps Room membership commands available while realtime is offline", async () => {
    realtimeFixture.status = "offline";

    await renderRoomSurface("room-gtm-launch");

    fireEvent.click(
      await screen.findByRole("button", {
        name: new RegExp(
          `^${translate(roomSurfaceMessages.openDetails, { name: ".*" })}$`,
        ),
      }),
    );
    await screen.findByTestId("panel-room-settings");
    expect(
      await screen.findByRole("button", { name: "Add member" }),
    ).toBeEnabled();
  });

  it("opens Room settings and rejoins after reload when departed room documents return 404", async () => {
    const runtime = surfaceRuntime();
    const room = await teamHubData(
      runtime.client.api.GET("/v0/rooms/{roomId}", {
        params: { path: { roomId: "room-all" } },
      }),
    );
    let participation: "joined" | "left" = "left";
    runtime.server.on("GET", "/v0/rooms/{roomId}", () => ({
      ...room,
      participation,
    }));
    runtime.server.on("PUT", "/v0/rooms/{roomId}/participation", ({ body }) => {
      const next = (body as { status: "joined" | "left" }).status;
      participation = next;
      return { ...room, participation: next };
    });
    const listDocuments = vi.fn(() =>
      participation === "left"
        ? teamHubErrorResponse(
            404,
            "RESOURCE_NOT_FOUND",
            "resource was not found",
          )
        : { items: [], page: { has_more: false } },
    );
    runtime.server.on("GET", "/v0/rooms/{roomId}/documents", listDocuments);

    await renderRoomSurface("room-all", "", runtime);
    listDocuments.mockClear();

    fireEvent.click(
      await screen.findByRole("button", {
        name: translate(roomSurfaceMessages.openDetails, { name: room.name }),
      }),
    );

    const panel = await screen.findByTestId("panel-room-settings");
    const joinButton = await within(panel).findByRole("button", {
      name: translate(chatMessages.joinRoom, { name: room.name }),
    });
    expect(joinButton).toBeVisible();
    expect(listDocuments).not.toHaveBeenCalled();

    fireEvent.click(joinButton);
    await waitFor(() => {
      expect(participation).toBe("joined");
    });
    await waitFor(() => {
      expect(listDocuments).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(
        within(panel).queryByRole("button", {
          name: translate(chatMessages.joinRoom, { name: room.name }),
        }),
      ).not.toBeInTheDocument();
    });
  });

  it("uses the Direct Room adapter in live mode to hide group controls", async () => {
    const runtime = {
      ...surfaceRuntime(),
      mode: "live" as const,
    };

    await renderRoomSurface("room-dm-codex", "", runtime);

    expect(await screen.findByRole("heading", { name: "Codex" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Open Room members" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Room settings" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Delete Room" }),
    ).not.toBeInTheDocument();
  });

  it("removes the Sponsor's direct Room together with its Agent", async () => {
    const runtime = surfaceRuntime();

    const directRoom = await teamHubData(
      runtime.client.api.GET("/v0/rooms/{roomId}", {
        params: { path: { roomId: "room-dm-codex" } },
      }),
    );
    await teamHubDone(
      runtime.client.api.DELETE("/v0/tenants/{tenantId}/agents/{agentId}", {
        params: {
          path: {
            tenantId: "tenant-northstar",
            agentId: directRoom.direct_peer!.id,
          },
        },
      }),
    );

    await expect(
      teamHubData(
        runtime.client.api.GET("/v0/rooms/{roomId}", {
          params: { path: { roomId: directRoom.id } },
        }),
      ),
    ).rejects.toThrow();
    const rooms = await teamHubData(
      runtime.client.api.GET("/v0/tenants/{tenantId}/rooms", {
        params: { path: { tenantId: "tenant-northstar" } },
      }),
    );
    expect(rooms.items.some((room) => room.id === directRoom.id)).toBe(false);
  });

  it("aligns deleted-Agent Direct Room header and delete dialog names with direct_peer", async () => {
    const runtime = surfaceRuntime();
    const directRoom = await teamHubData(
      runtime.client.api.GET("/v0/rooms/{roomId}", {
        params: { path: { roomId: "room-dm-codex" } },
      }),
    );
    runtime.server.on("GET", "/v0/rooms/{roomId}", () => ({
      ...directRoom,
      direct_peer: {
        ...directRoom.direct_peer!,
        display_name: "Renamed Codex",
      },
      direct_peer_active: false,
      name: "Old Codex",
    }));
    // Revoked Agents are excluded from the active tenant actors catalog.
    runtime.server.on("GET", "/v0/tenants/{tenantId}/actors", () => ({
      items: runtime.seed.actors.filter(
        (actor) => actor.id !== directRoom.direct_peer!.id,
      ),
      page: { has_more: false },
    }));
    const deleteRoom = vi.fn<TestRouteHandler>(() => undefined);
    runtime.server.on("DELETE", "/v0/rooms/{roomId}", deleteRoom);

    const router = await renderRoomSurface("room-dm-codex", "", runtime);

    expect(
      await screen.findByRole("heading", { name: "Renamed Codex" }),
    ).toBeVisible();

    expect(screen.queryByRole("button", { name: "Archive Room" })).toBeNull();
    fireEvent.click(
      screen.getByRole("button", {
        name: translate(roomListMessages.moreActions, {
          name: "Renamed Codex",
        }),
      }),
    );
    expect(
      screen.getByRole("menuitem", { name: /^Archive this Room/ }),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Delete this Room…" }),
    );

    const dialog = await screen.findByRole("dialog", { name: "Delete Room" });
    expect(dialog).toHaveTextContent(
      "Renamed Codex will be deleted. Its messages, files, and history will no longer be available. Permanent deletion also removes search access.",
    );
    expect(
      within(dialog).getByRole("button", { name: "Archive instead" }),
    ).toBeVisible();
    expect(dialog).not.toHaveTextContent("Old Codex");
    expect(within(dialog).queryByRole("textbox")).not.toBeInTheDocument();

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Delete Room" }),
    );
    await waitFor(() => expect(deleteRoom).toHaveBeenCalledOnce());
    await screen.findByText("Rooms");
    expect(router.state.location.pathname).toBe("/t/tenant-northstar/rooms");
  });

  it("defaults to Agent Info and preserves an explicit close across Room visits", async () => {
    const router = await renderRoomSurface("room-dm-codex", "");
    fireEvent.click(
      await screen.findByRole("button", { name: "Show sidebar" }),
    );
    expect(
      await screen.findByRole("tab", { name: "Agent · Codex" }),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Close Agent · Codex" }),
    );
    expect(
      await screen.findByRole("heading", { name: "Conversation details" }),
    ).toBeVisible();
    await act(async () => {
      await router.navigate("/t/tenant-northstar/rooms/room-all/chat");
    });
    await act(async () => {
      await router.navigate("/t/tenant-northstar/rooms/room-dm-codex/chat");
    });
    const showSidebar = screen.queryByRole("button", { name: "Show sidebar" });
    if (showSidebar) fireEvent.click(showSidebar);
    expect(
      await screen.findByRole("heading", { name: "Conversation details" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("tab", { name: "Agent · Codex" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Agent info" }));
    expect(
      await screen.findByRole("tab", { name: "Agent · Codex" }),
    ).toBeVisible();
  });

  it("opens Collaboration in the closed sidebar when an Agent publishes team.md", async () => {
    await renderRoomSurface("room-all");
    expect(
      await screen.findByRole("button", { name: "Show sidebar" }),
    ).toBeVisible();

    act(() => realtimeFixture.onTeamMdPublished?.());

    const sidebar = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    expect(
      within(sidebar).getByRole("tab", { name: "Collaboration" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      await within(sidebar).findByText(
        "Review the launch plan against implementation evidence.",
      ),
    ).toBeVisible();
  });

  it("auto-opens a previewable Agent file in the sidebar and switches to it while keeping earlier tabs", async () => {
    const runtime = surfaceRuntime();
    const recordOpen = listenForRecentOpens(runtime);
    const htmlDoc = await seedRoomUpload(runtime, "bike-html", {
      file: new File(["<h1>Bike</h1>"], "bike.html", { type: "text/html" }),
      representationFormat: "html",
    });
    const htmlVersion = htmlDoc.current_version!;
    const secondHtmlDoc = await seedRoomUpload(runtime, "summary-html", {
      file: new File(["<h1>Summary</h1>"], "summary.html", {
        type: "text/html",
      }),
      representationFormat: "html",
    });
    const secondHtmlVersion = secondHtmlDoc.current_version!;

    await renderRoomSurface("room-all", "", runtime);
    expect(
      await screen.findByRole("button", { name: "Show sidebar" }),
    ).toBeVisible();

    act(() =>
      realtimeFixture.onMessageCreated?.({
        id: "message-agent-html",
        tenant_id: "tenant-northstar",
        room_id: "room-all",
        author: {
          id: "actor-codex",
          kind: "agent",
          display_name: "Codex",
          tenant_id: "tenant-northstar",
        },
        message_kind: "conversation",
        raw_message: "bike.html",
        segments: [
          {
            type: "file",
            content: "bike.html",
            document_id: htmlDoc.id,
            document_version_id: htmlVersion.id,
            filename: "bike.html",
            media_type: "text/html",
          },
        ],
        attachments: [
          {
            id: "att-bike-html",
            document_id: htmlDoc.id,
            document_version_id: htmlVersion.id,
            filename: "bike.html",
            media_type: "text/html",
            size_bytes: 13,
            sha256: htmlVersion.sha256,
            available: true,
          },
        ],
        created_at: "2026-11-27T10:00:00Z",
      }),
    );

    const sidebar = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    expect(
      await within(sidebar).findByRole("tab", { name: "bike.html" }),
    ).toHaveAttribute("aria-selected", "true");

    // A second delivered file switches the active tab without closing the first.
    act(() =>
      realtimeFixture.onMessageCreated?.({
        id: "message-agent-html-2",
        tenant_id: "tenant-northstar",
        room_id: "room-all",
        author: {
          id: "actor-codex",
          kind: "agent",
          display_name: "Codex",
          tenant_id: "tenant-northstar",
        },
        message_kind: "conversation",
        raw_message: "summary.html",
        segments: [
          {
            type: "file",
            content: "summary.html",
            document_id: secondHtmlDoc.id,
            document_version_id: secondHtmlVersion.id,
            filename: "summary.html",
            media_type: "text/html",
          },
        ],
        attachments: [
          {
            id: "att-summary-html",
            document_id: secondHtmlDoc.id,
            document_version_id: secondHtmlVersion.id,
            filename: "summary.html",
            media_type: "text/html",
            size_bytes: 16,
            sha256: secondHtmlVersion.sha256,
            available: true,
          },
        ],
        created_at: "2026-11-27T10:01:00Z",
      }),
    );

    expect(
      await within(sidebar).findByRole("tab", { name: "summary.html" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      within(sidebar).getByRole("tab", { name: "bike.html" }),
    ).toHaveAttribute("aria-selected", "false");
    expect(recordOpen).not.toHaveBeenCalled();
    fireEvent.click(within(sidebar).getByRole("tab", { name: "bike.html" }));
    await waitFor(() => expect(recordOpen).toHaveBeenCalledTimes(1));
    expect(recordOpen).toHaveBeenCalledWith(
      expect.objectContaining({ params: { documentId: htmlDoc.id } }),
    );
    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Close bike.html" }),
    );
    await waitFor(() =>
      expect(
        within(sidebar).getByRole("tab", { name: "summary.html" }),
      ).toHaveAttribute("aria-selected", "true"),
    );
    expect(recordOpen).toHaveBeenCalledTimes(1);
  });

  it("does not auto-open the sidebar for a non-previewable Agent zip or a Human html file", async () => {
    const runtime = surfaceRuntime();
    const htmlDoc = await seedRoomUpload(runtime, "human-html", {
      file: new File(["<p>Hi</p>"], "human.html", { type: "text/html" }),
      representationFormat: "html",
    });
    const htmlVersion = htmlDoc.current_version!;

    await renderRoomSurface("room-all", "", runtime);
    expect(
      await screen.findByRole("button", { name: "Show sidebar" }),
    ).toBeVisible();

    act(() =>
      realtimeFixture.onMessageCreated?.({
        id: "message-agent-zip",
        tenant_id: "tenant-northstar",
        room_id: "room-all",
        author: {
          id: "actor-codex",
          kind: "agent",
          display_name: "Codex",
          tenant_id: "tenant-northstar",
        },
        message_kind: "conversation",
        raw_message: "lev8-gtm-assets.zip",
        segments: [
          {
            type: "file",
            content: "lev8-gtm-assets.zip",
            document_id: "document-lev8-gtm-assets",
            document_version_id: "document-lev8-gtm-assets-version-1",
            filename: "lev8-gtm-assets.zip",
            media_type: "application/zip",
          },
        ],
        attachments: [
          {
            id: "att-zip",
            document_id: "document-lev8-gtm-assets",
            document_version_id: "document-lev8-gtm-assets-version-1",
            filename: "lev8-gtm-assets.zip",
            media_type: "application/zip",
            size_bytes: 45,
            sha256:
              "70b1f586b40a29afa751fe326d68367257655aa296caca0c9a29c52c10c70021",
            available: true,
          },
        ],
        created_at: "2026-11-27T10:00:00Z",
      }),
    );

    expect(
      screen.queryByRole("complementary", { name: "Panel sidebar" }),
    ).not.toBeInTheDocument();

    act(() =>
      realtimeFixture.onMessageCreated?.({
        id: "message-human-html",
        tenant_id: "tenant-northstar",
        room_id: "room-all",
        author: {
          id: "actor-jenny",
          kind: "human",
          display_name: "Jenny",
          tenant_id: "tenant-northstar",
        },
        message_kind: "conversation",
        raw_message: "human.html",
        segments: [
          {
            type: "file",
            content: "human.html",
            document_id: htmlDoc.id,
            document_version_id: htmlVersion.id,
            filename: "human.html",
            media_type: "text/html",
          },
        ],
        attachments: [
          {
            id: "att-human-html",
            document_id: htmlDoc.id,
            document_version_id: htmlVersion.id,
            filename: "human.html",
            media_type: "text/html",
            size_bytes: 9,
            sha256: htmlVersion.sha256,
            available: true,
          },
        ],
        created_at: "2026-11-27T10:01:00Z",
      }),
    );

    expect(
      screen.queryByRole("complementary", { name: "Panel sidebar" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show sidebar" })).toBeVisible();
  });

  it("opens Agent editing from the Direct Room header avatar", async () => {
    await renderRoomSurface("room-dm-codex");
    const avatar = await screen.findByRole("button", {
      name: translate(roomSurfaceMessages.openDetails, { name: "Codex" }),
    });
    expect(
      within(avatar).getByRole("img", { name: "Codex avatar" }),
    ).toBeVisible();
    fireEvent.click(avatar);
    const sidebar = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    expect(
      within(sidebar).getByRole("tab", { name: "Agent · Codex" }),
    ).toBeVisible();
    expect(
      await within(sidebar).findByRole("button", {
        name: "Edit instructions",
      }),
    ).toBeVisible();
    // A second click on the header chip folds the panel away again.
    expect(avatar).toHaveAttribute("aria-expanded", "true");
    expect(avatar).toHaveAccessibleName(
      translate(roomSurfaceMessages.closeDetails, { name: "Codex" }),
    );
    fireEvent.click(avatar);
    await waitFor(() =>
      expect(avatar).toHaveAttribute("aria-expanded", "false"),
    );
    expect(avatar).toHaveAccessibleName(
      translate(roomSurfaceMessages.openDetails, { name: "Codex" }),
    );
  });

  it("switches to Room details when clicking the header chip while another sidebar tab is active", async () => {
    await renderRoomSurface();
    fireEvent.click(
      await screen.findByRole("button", { name: "Show sidebar" }),
    );
    const sidebar = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    fireEvent.click(
      await within(sidebar).findByRole("button", { name: /Files/ }),
    );
    await within(sidebar).findByRole("tab", { name: "Files" });

    const chip = screen.getByRole("button", {
      name: translate(roomSurfaceMessages.openDetails, { name: "all" }),
    });
    expect(chip).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(chip);

    expect(
      await within(sidebar).findByTestId("panel-room-settings"),
    ).toBeVisible();
    expect(chip).toHaveAttribute("aria-expanded", "true");
    expect(chip).toHaveAccessibleName(
      translate(roomSurfaceMessages.closeDetails, { name: "all" }),
    );
  });

  it("defaults the Agent DM sidebar to Agent info and offers it beside Documents", async () => {
    await renderRoomSurface("room-dm-codex");
    fireEvent.click(
      await screen.findByRole("button", { name: "Show sidebar" }),
    );
    let sidebar = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    const infoTab = await within(sidebar).findByRole("tab", {
      name: "Agent · Codex",
    });
    expect(infoTab).toHaveAttribute("aria-selected", "true");
    expect(within(sidebar).getByLabelText("Agent info")).toBeVisible();
    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Add panel view" }),
    );
    expect(
      await screen.findByRole("menuitem", { name: "Agent info" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: "Files" }));
    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Hide sidebar" }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Show sidebar" }),
      ).toBeVisible(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
    sidebar = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    await waitFor(() =>
      expect(
        within(sidebar).getByRole("tab", { name: /^(Documents|Files)$/ }),
      ).toHaveAttribute("aria-selected", "true"),
    );
    // Closing every view exposes the same two destinations in the launcher.
    const closeBtn = (name: RegExp | string) =>
      within(sidebar).findByRole("button", { name });
    fireEvent.click(await closeBtn(/^Close (Documents|Files)$/));
    fireEvent.click(await closeBtn("Close Agent · Codex"));
    fireEvent.click(
      await within(sidebar).findByRole("button", { name: "Agent info" }),
    );
    expect(await within(sidebar).findByLabelText("Agent info")).toBeVisible();
  });

  it.each(["online", "offline"] as const)(
    "hides runtime configuration when the Local Computer is %s",
    async (status) => {
      const runtime = surfaceRuntime();
      runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        page: { has_more: false },
        items: runtime.seed.tenantAgents.map((item) =>
          item.actor.id === "actor-codex"
            ? {
                ...item,
                runtime: {
                  ...item.runtime,
                  placement: {
                    type: "local" as const,
                    computer_id: "computer-alex",
                    workspace_grant_id: "grant-alex",
                    runtime_type: "codex" as const,
                  },
                },
              }
            : item,
        ),
      }));
      const page = await readAgentAvailability(runtime);
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/agent-availability",
        () => ({
          ...page,
          items: page.items.map((item) =>
            item.actor_id === "actor-codex"
              ? {
                  ...item,
                  local_runtime_status: {
                    computer_id: "computer-alex",
                    display_name: "Alex development computer",
                    computer_status: status,
                    runtime_type: "codex" as const,
                    status: "ready" as const,
                    version: "0.155.1",
                  },
                }
              : item,
          ),
        }),
      );
      await renderRoomSurface("room-all", "?profile=actor-codex", runtime);
      const profile = await screen.findByTestId(
        "panel-tab-agent-info",
        {},
        { timeout: 10_000 },
      );
      expect(
        within(profile).queryByRole("button", { name: "Runtime" }),
      ).toBeNull();
      expect(
        within(profile).getByRole("tab", { name: "Details" }),
      ).toBeVisible();
    },
  );

  async function busyCodexRuntime() {
    const runtime = surfaceRuntime();
    const page = await readAgentAvailability(runtime);
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/agent-availability",
      () => ({
        ...page,
        items: page.items.map((item) =>
          item.actor_id === "actor-codex"
            ? {
                ...item,
                availability: { ...item.availability, active_task_count: 1 },
              }
            : item,
        ),
      }),
    );
    return runtime;
  }

  it("keeps the profile editable but locks the Runtime while the Agent works", async () => {
    await renderRoomSurface(
      "room-all",
      "?profile=actor-codex",
      await busyCodexRuntime(),
    );
    const profile = await screen.findByTestId("panel-tab-agent-info");
    expect(
      within(profile).queryByRole("button", { name: "Runtime" }),
    ).toBeNull();
    fireEvent.click(within(profile).getByRole("tab", { name: "Details" }));
    expect(
      within(profile).queryByText(/Name, instructions, and runtime/),
    ).toBeNull();
    fireEvent.click(
      within(profile).getByRole("button", { name: "Edit instructions" }),
    );
    const editor = screen.getByRole("dialog", { name: "Edit instructions" });
    expect(within(editor).getByLabelText("Agent instructions")).toBeEnabled();
  });

  it("opens editable Agent information in the existing Room sidebar", async () => {
    await renderRoomSurface("room-all", "?profile=actor-codex");

    const sidebar = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    const profile = await within(sidebar).findByTestId("panel-tab-agent-info");
    const room = screen.getByRole("main", { name: "Room all" });
    expect(
      within(sidebar).getByRole("tab", { name: "Agent · Codex" }),
    ).toBeVisible();
    expect(
      within(profile).queryByRole("button", { name: "Runtime" }),
    ).toBeNull();
    fireEvent.click(within(profile).getByRole("tab", { name: "Details" }));
    // The header shows the name and status; the description is not repeated.
    expect(profile).not.toHaveTextContent(
      "Coding Agent for repository analysis and implementation.",
    );
    expect(room).toHaveClass("min-w-0");
    expect(room).not.toHaveClass("min-w-[640px]");
    expect(
      screen.queryByRole("complementary", { name: "Codex profile" }),
    ).not.toBeInTheDocument();
    expect(within(profile).getByRole("tab", { name: "Details" })).toBeVisible();
    expect(within(profile).queryByRole("tab", { name: "Logs" })).toBeNull();
    fireEvent.click(within(profile).getByRole("tab", { name: "Connectors" }));
    expect(
      within(profile).queryByRole("button", { name: "Activity" }),
    ).toBeNull();
    fireEvent.click(within(profile).getByRole("tab", { name: "Details" }));
    expect(
      within(profile).getByRole("button", { name: "Edit instructions" }),
    ).toBeVisible();
    expect(within(profile).getByRole("tab", { name: "Details" })).toBeVisible();
    expect(
      within(profile).getByRole("button", { name: /Remove Agent/ }),
    ).toBeVisible();
    fireEvent.click(
      within(profile).getByRole("button", { name: "Edit instructions" }),
    );
    const editor = screen.getByRole("dialog", { name: "Edit instructions" });
    expect(editor).toBeVisible();
    expect(
      within(editor).queryByLabelText("Agent name"),
    ).not.toBeInTheDocument();
    expect(within(editor).getByLabelText("Agent instructions")).toBeVisible();
  });

  it("lets the Human rename their Another Me but not edit its instructions", async () => {
    await renderRoomSurface("room-all", "?profile=actor-delegate");

    const profile = await screen.findByTestId("panel-tab-agent-info");
    expect(
      within(profile).queryByRole("button", { name: "Edit instructions" }),
    ).not.toBeInTheDocument();
    fireEvent.click(within(profile).getByRole("button", { name: /Edit name/ }));
    const name = within(profile).getByRole("textbox", { name: "Agent name" });
    fireEvent.change(name, { target: { value: "Jenny's Twin" } });
    fireEvent.keyDown(name, { key: "Enter" });
    expect(
      await within(profile).findByRole("heading", { name: "Jenny's Twin" }),
    ).toBeVisible();
  });

  it("keeps the Figma Room open by default and opens the panel launcher on demand", async () => {
    await renderRoomSurface("room-all", "");

    expect(
      screen.queryByRole("complementary", { name: "Panel sidebar" }),
    ).not.toBeInTheDocument();
    // Room metadata resolves behind Suspense; this checks availability, not a 1s SLA.
    const chat = await screen.findByRole("main", { name: "Room all" });
    expect(chat).toHaveClass("flex", "min-w-0");
    expect(chat).not.toHaveClass("min-w-[640px]");
    expect(chat.parentElement).toHaveClass("min-w-0");
    expect(chat.parentElement).not.toHaveClass("min-w-[912px]");

    fireEvent.click(within(chat).getByRole("button", { name: "Show sidebar" }));
    const sidebar = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    expect(sidebar).not.toHaveTextContent("No views open");
    expect(
      within(sidebar).queryByRole("button", { name: "Agent info" }),
    ).toBeNull();
    expect(
      within(sidebar).getByRole("button", { name: "Files" }),
    ).toBeVisible();
    expect(
      within(sidebar).queryByRole("button", { name: "Room info" }),
    ).not.toBeInTheDocument();
    expect(
      within(sidebar).queryByRole("button", { name: "Add panel view" }),
    ).not.toBeInTheDocument();
    expect(
      within(chat).queryByRole("button", { name: "Show sidebar" }),
    ).not.toBeInTheDocument();
    expect(
      within(screen.getByRole("main", { name: "Room all" })).queryByRole(
        "button",
        { name: "Hide sidebar" },
      ),
    ).not.toBeInTheDocument();
    expect(chat).toHaveClass("flex", "min-w-0");
    expect(chat).not.toHaveClass("hidden");
    expect(chat.parentElement).toHaveClass("w-full", "min-w-0");
    // Clipped rather than hidden: a hidden box scrolls to reveal a focused
    // field in the parked panel, which snapped the panel open with no slide.
    expect(chat.parentElement?.parentElement).toHaveClass(
      "min-w-0",
      "overflow-clip",
    );
    expect(chat.parentElement?.parentElement).toHaveAttribute(
      "data-detail-open",
      "true",
    );

    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Hide sidebar" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("complementary", { name: "Panel sidebar" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("restores focus after a Room trigger replaces the default launcher", async () => {
    await renderRoomSurface("room-all", "", surfaceRuntime(), <RoomChat />);

    const message = (await screen.findAllByRole("article")).find((article) =>
      article.textContent?.includes("Keep the first release focused"),
    );
    expect(message).toBeDefined();
    const trigger = within(message!).getByRole("button", {
      name: "More message actions",
    });
    trigger.focus();
    fireEvent.click(trigger);
    const item = screen.getByRole("menuitem", { name: "Reply to thread" });
    item.focus();
    fireEvent.click(item);

    const sidebar = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    // The user chose to write, so the ready Thread composer takes focus.
    await waitFor(() =>
      expect(within(sidebar).getByLabelText("Reply in Thread")).toHaveFocus(),
    );
    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Hide sidebar" }),
    );

    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("opens an unloaded Activity reply in Room chat from a maximized sidebar", async () => {
    const runtime = surfaceRuntime();
    const roomId = "room-all";
    const activityRunStatusId = "run-status-checklist-review";
    const messageId = "unloaded-activity-reply";
    const body = "The published reply sits outside recent Room history.";
    const source = runtime.seed.messagesByRoom
      .get(roomId)!
      .find((message) => message.id === "message-2")!;
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages/{messageId}", () => ({
      ...source,
      id: messageId,
      raw_message: body,
      segments: [{ type: "text", content: body }],
    }));
    runtime.seed.runtimePresentationEventsByRunStatusId.set(
      activityRunStatusId,
      [
        {
          event_ordinal: "1",
          segment_id: "runtime-segment-test",
          message_id: messageId,
          message_room_id: roomId,
          event: {
            type: "presentation.output_created",
            output_id: messageId,
            output_kind: "message",
            surface: "room_timeline",
          },
        },
      ],
    );
    openPanelTab(
      { accountId: "account-jenny", roomId, tenantId: "tenant-northstar" },
      {
        kind: "agentActivity",
        actorId: "actor-codex",
        activityRunStatusId,
        title: "Codex",
      },
    );
    const router = await renderRoomSurface(roomId, "", runtime, <RoomChat />);
    const sidebar = await openPanelLauncher();
    const reply = await within(sidebar).findByRole("button", {
      name: "Prepared a reply",
    });
    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Maximize sidebar" }),
    );
    expect(sidebar).toHaveAttribute("data-maximized", "true");
    fireEvent.click(reply);

    const linked = await screen.findByRole("region", {
      name: "Linked source Message",
    });
    expect(await within(linked).findByText(body)).toBeVisible();
    expect(router.state.location.search).toBe(`?message=${messageId}`);
    expect(sidebar).not.toHaveAttribute("data-maximized");
  });

  it("opens Documents from the launcher even without a focused file", async () => {
    await renderRoomSurface("room-all", "");

    const sidebar = await openPanelLauncher();
    fireEvent.click(within(sidebar).getByRole("button", { name: "Files" }));
    expect(
      await within(sidebar).findByTestId("panel-tab-file-library"),
    ).toBeVisible();
  });

  it("resolves a panel root from an older Message page", async () => {
    const runtime = await authenticatedFixtureRuntime();
    const allMessages = await teamHubData(
      runtime.client.api.GET("/v0/rooms/{roomId}/messages", {
        params: { path: { roomId: "room-all" } },
      }),
    );
    let olderAttempts = 0;
    const listMessages = vi.fn(({ query }: TestRouteRequest) => {
      if (query.get("cursor") === "older") {
        olderAttempts += 1;
        if (olderAttempts === 1) {
          throw new Error("Older history is temporarily unavailable.");
        }
        return {
          items: [allMessages.items[1]!],
          page: { has_more: false },
          snapshot_room_seq: allMessages.snapshot_room_seq,
        };
      }
      return {
        items: [allMessages.items.at(-1)!],
        page: { has_more: true, next_cursor: "older" },
        snapshot_room_seq: allMessages.snapshot_room_seq,
      };
    });
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", listMessages);

    seedPanelTabs({
      openMessageIds: ["message-2"],
      activeMessageId: "message-2",
    });
    await renderRoomSurface("room-all", "", runtime);

    const sidebar = await openPanelLauncher();
    await within(sidebar).findByText("Task could not be loaded");
    fireEvent.click(within(sidebar).getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(
        screen.getByRole("complementary", { name: "Panel sidebar" }),
      ).toHaveTextContent("Reviewed the checklist"),
    );
    expect(olderAttempts).toBeGreaterThanOrEqual(2);
    expect(
      listMessages.mock.calls.some(
        ([request]) =>
          request.params.roomId === "room-all" &&
          request.query.get("cursor") === "older",
      ),
    ).toBe(true);
  });

  it("resolves a valid panel when the Profile URL is invalid", async () => {
    seedPanelTabs({
      openMessageIds: ["message-2"],
      activeMessageId: "message-2",
    });
    await renderRoomSurface("room-all", "?profile=actor-missing");

    const sidebar = await openPanelLauncher();
    expect(sidebar).toHaveTextContent("Reviewed the checklist");
  });

  it("keeps an unknown panel message recoverable instead of blanking the Room", async () => {
    seedPanelTabs({
      openMessageIds: ["message-missing"],
      activeMessageId: "message-missing",
    });
    const router = await renderRoomSurface("room-all");

    const sidebar = await openPanelLauncher();
    expect(sidebar).toHaveTextContent("This message no longer exists");
    expect(
      within(sidebar).getByRole("tablist", { name: "Panel tabs" }),
    ).toBeVisible();
    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Close message-missing" }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("complementary", { name: "Panel sidebar" }),
      ).toHaveTextContent("Files"),
    );
    expect(router.state.location.search).toBe("");
  });

  it("keeps panel tabs mounted when the active message is missing and can switch", async () => {
    seedPanelTabs({
      openMessageIds: ["message-2", "message-missing"],
      activeMessageId: "message-missing",
    });
    await renderRoomSurface("room-all");

    const sidebar = await openPanelLauncher();
    const tablist = within(sidebar).getByRole("tablist", {
      name: "Panel tabs",
    });
    expect(
      within(tablist).getByRole("tab", { name: /Reviewed/ }),
    ).toBeVisible();
    expect(
      within(tablist).getByRole("tab", { name: "message-missing" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(sidebar).toHaveTextContent("This message no longer exists");

    fireEvent.click(within(tablist).getByRole("tab", { name: /Reviewed/ }));
    await waitFor(() =>
      expect(sidebar).toHaveTextContent("Reviewed the checklist"),
    );
    expect(
      within(sidebar).getByRole("tablist", { name: "Panel tabs" }),
    ).toBeVisible();
  });

  it("stays open on a neighbor when closing a missing-message tab", async () => {
    seedPanelTabs({
      openMessageIds: ["message-2", "message-missing"],
      activeMessageId: "message-missing",
    });
    await renderRoomSurface("room-all");

    const sidebar = await openPanelLauncher();
    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Close message-missing" }),
    );

    await waitFor(() =>
      expect(
        screen.getByRole("complementary", { name: "Panel sidebar" }),
      ).toHaveTextContent("Reviewed the checklist"),
    );
  });

  it("shows a Room Run's status only in the Room composer while a Thread is open", async () => {
    await renderRoomSurface("room-all", "", surfaceRuntime(), <RoomChat />);

    const message = (await screen.findAllByRole("article")).find((article) =>
      article.textContent?.includes("Keep the first release focused"),
    );
    fireEvent.click(
      within(message!).getByRole("button", { name: "More message actions" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Reply to thread" }));
    const sidebar = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    await waitFor(() =>
      expect(within(sidebar).getByLabelText("Reply in Thread")).toBeEnabled(),
    );
    const dock = await screen.findByTestId("agent-streaming-status-dock");
    // room-all has an active Run and the Thread has none: the Thread
    // composer shows no status, and the Room's is not repeated there.
    expect(screen.getAllByTestId("agent-streaming-status-dock")).toHaveLength(
      1,
    );
    expect(sidebar).not.toContainElement(dock);
  });

  it("keeps a newly sent structured Mention interactive inside its Thread panel", async () => {
    const runtime = await authenticatedFixtureRuntime();
    const router = await renderRoomSurface(
      "room-all",
      "",
      runtime,
      <RoomChat />,
    );
    const composer = await screen.findByLabelText("Message Room");

    fireEvent.change(composer, { target: { value: "@Cod" } });
    fireEvent.click(screen.getByRole("option", { name: /Codex/ }));
    fireEvent.click(screen.getByRole("button", { name: "Steer message" }));

    await waitFor(() =>
      expect(screen.queryByText("Sending...")).not.toBeInTheDocument(),
    );
    const mention = screen.getByRole("button", { name: "@Codex" });
    const message = mention.closest("article")!;
    fireEvent.click(
      within(message).getByRole("button", { name: "More message actions" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "Reply to thread" }));
    const sidebar = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    fireEvent.click(within(sidebar).getByRole("button", { name: "@Codex" }));

    await waitFor(() =>
      expect(
        within(sidebar).getByRole("tab", { name: "Agent · Codex" }),
      ).toBeVisible(),
    );
    expect(router.state.location.search).toBe("");
  });

  it("opens chat activity in a separate Activity tab", async () => {
    const runtime = await authenticatedFixtureRuntime();
    const router = await renderRoomSurface(
      "room-all",
      "",
      runtime,
      <RoomChat />,
    );

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Open Agents working activity",
      }),
    );
    const sidebar = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    expect(
      await within(sidebar).findByRole("tab", {
        name: /Activity · Codex/,
      }),
    ).toBeVisible();
    expect(
      within(sidebar).getByRole("heading", { name: "Codex activity" }),
    ).toBeVisible();
    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Back to Activity" }),
    );
    expect(
      (
        await within(sidebar).findAllByRole("button", {
          name: /View Codex activity/,
        })
      ).length,
    ).toBeGreaterThan(0);
    expect(router.state.location.search).toBe("");
    expect(
      screen.queryByRole("complementary", { name: "Codex profile" }),
    ).not.toBeInTheDocument();
  });

  it("opens Agent selection from Room membership in the sidebar", async () => {
    const runtime = surfaceRuntime();
    let releaseActors!: () => void;
    const actorsReady = new Promise<void>((resolve) => {
      releaseActors = resolve;
    });
    runtime.server.on("GET", "/v0/tenants/{tenantId}/actors", async () => {
      await actorsReady;
      return { items: runtime.seed.actors, page: { has_more: false } };
    });
    await renderRoomSurface("room-all", "", runtime);

    fireEvent.click(
      await screen.findByRole("button", {
        name: new RegExp(
          `^${translate(roomSurfaceMessages.openDetails, { name: ".*" })}$`,
        ),
      }),
    );
    // The header is ready before the Actors needed by the members section.
    expect(
      screen.queryByRole("region", { name: "Room members" }),
    ).not.toBeInTheDocument();
    releaseActors();
    await screen.findByTestId("panel-room-settings");
    const members = await screen.findByRole("region", { name: "Room members" });
    expect(members).toBeVisible();
    expect(
      within(members).getByRole("button", { name: "Remove Codex" }),
    ).toBeVisible();

    fireEvent.click(
      within(members).getByRole("button", { name: "Open Codex profile" }),
    );
    const sidebar = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    expect(
      within(sidebar).getByRole("tab", { name: "Agent · Codex" }),
    ).toBeVisible();
  });

  it("offers the Figma launcher destinations without a New Thread command", async () => {
    await renderRoomSurface("room-all", "");

    const sidebar = await openPanelLauncher();

    expect(
      within(sidebar).queryByRole("button", { name: "Thread" }),
    ).not.toBeInTheDocument();
    expect(
      within(sidebar).getByRole("button", { name: "Files" }),
    ).toBeVisible();
    expect(
      within(sidebar).queryByRole("button", { name: "Room info" }),
    ).not.toBeInTheDocument();
  });

  it("records a file opened from chat even when its tab is already mounted", async () => {
    const runtime = surfaceRuntime();
    const recordOpen = listenForRecentOpens(runtime);
    const documentId = "document-top-level-architecture";
    function ChatFile() {
      const { openPanelTab } = useRoomOutletContext();
      return (
        <button
          type="button"
          onClick={() =>
            openPanelTab({
              kind: "file",
              documentId,
              title: "top-level-architecture.svg",
              previewCurrentVersion: true,
            })
          }
        >
          Open attachment
        </button>
      );
    }
    await renderRoomSurface("room-all", "", runtime, <ChatFile />);
    const file = await screen.findByRole("button", { name: "Open attachment" });
    fireEvent.click(file);
    await screen.findByRole("tab", { name: /top-level-architecture.svg/ });
    await waitFor(() => expect(recordOpen).toHaveBeenCalledTimes(1));
    fireEvent.click(file);
    await waitFor(() => expect(recordOpen).toHaveBeenCalledTimes(2));
    expect(recordOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({ params: { documentId } }),
    );
  });

  it("records only the files actually restored when the closed stack changes outside React", async () => {
    const runtime = surfaceRuntime();
    const recordOpen = listenForRecentOpens(runtime);
    await renderRoomSurface("room-all", "", runtime);
    await openPanelLauncher();
    const scope = {
      accountId: "account-jenny",
      tenantId: "tenant-northstar",
      roomId: "room-all",
    };
    // Another window closes two files without updating this render.
    const first = "document-top-level-architecture";
    const second = "document-room-agent-flow";
    for (const documentId of [first, second]) {
      openPanelTab(scope, { kind: "file", documentId, title: documentId });
      closePanelTab(scope, panelTabKey("file", { documentId }));
    }
    // Repeat before React renders again, including one press on an empty stack.
    act(() => {
      for (let i = 0; i < 3; i++)
        fireEvent.keyDown(window, { key: "t", metaKey: true, shiftKey: true });
    });
    await waitFor(() => expect(recordOpen).toHaveBeenCalledTimes(2));
    expect(recordOpen).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ params: { documentId: second } }),
    );
    expect(recordOpen).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ params: { documentId: first } }),
    );
  });

  it("records a file selected in the Documents folder browser", async () => {
    const runtime = surfaceRuntime();
    const recordOpen = listenForRecentOpens(runtime);
    await renderRoomSurface("room-all", "", runtime);

    const sidebar = await openPanelLauncher();
    fireEvent.click(within(sidebar).getByRole("button", { name: "Files" }));

    expect(
      await within(sidebar).findByTestId("panel-tab-file-library"),
    ).toBeVisible();
    expect(
      screen.queryByRole("dialog", { name: "Choose a file" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      within(sidebar).getByRole("button", {
        name: "top-level-architecture.svg",
      }),
    );
    expect(
      within(sidebar).queryByRole("button", { name: "All files" }),
    ).not.toBeInTheDocument();
    expect(
      await within(sidebar).findByRole("tab", {
        name: /top-level-architecture.svg/,
      }),
    ).toBeVisible();
    expect(within(sidebar).getByRole("tab", { name: /Files/ })).toBeVisible();
    expect(recordOpen).toHaveBeenCalledTimes(1);
    expect(recordOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { documentId: "document-top-level-architecture" },
      }),
    );
  });

  it("opens the Thread panel from ?thread= deep links and clears the query when collapsed", async () => {
    function SearchProbe() {
      const location = useLocation();
      return <span data-testid="room-search">{location.search}</span>;
    }
    const runtime = surfaceRuntime();
    await renderRoomSurface(
      "room-all",
      "?thread=message-2&message=reply-target&highlight=checklist",
      runtime,
      <SearchProbe />,
    );

    const sidebar = await screen.findByRole("complementary", {
      name: "Panel sidebar",
    });
    expect(sidebar).toHaveAttribute("data-open", "true");
    expect(
      await within(sidebar).findByTestId("panel-tab-thread-message-2"),
    ).toBeVisible();

    fireEvent.click(
      within(sidebar).getByRole("button", { name: "Hide sidebar" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("room-search")).toHaveTextContent(""),
    );
    expect(sidebar).toHaveAttribute("data-open", "false");
  });

  it("exposes a single top-level main landmark on Room Chat and nested Room sub-pages", async () => {
    await renderRoomSurface("room-all", "", surfaceRuntime(), <RoomChat />);

    const chatMain = await screen.findByRole("main", { name: "Room all" });
    expect(chatMain).toBeVisible();
    expect(document.querySelectorAll("main")).toHaveLength(1);
    expect(document.querySelectorAll("main main")).toHaveLength(0);
  });

  it("avoids nested main landmarks when rendering HandOffPage inside RoomSurface", async () => {
    await renderRoomSurface(
      "room-gtm-launch",
      "",
      surfaceRuntime(),
      <HandOffPage />,
    );

    const main = await screen.findByRole("main", { name: "Room gtm-launch" });
    expect(main).toBeVisible();
    expect(await screen.findByLabelText("What needs doing")).toBeVisible();
    expect(document.querySelectorAll("main")).toHaveLength(1);
    expect(document.querySelectorAll("main main")).toHaveLength(0);
  });

  it("renders a direct Room safely when the direct Agent registration has null runtime (#631)", async () => {
    const runtime = surfaceRuntime();
    const originalAgents = await teamHubData(
      runtime.client.api.GET("/v0/tenants/{tenantId}/agents", {
        params: { path: { tenantId: "tenant-northstar" } },
      }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      ...originalAgents,
      items: originalAgents.items.map((agent) => ({
        ...agent,
        runtime: null,
      })),
    }));

    await renderRoomSurface("room-dm-codex", "", runtime);

    expect(await screen.findByRole("main")).toBeVisible();
  });

  it("toggles the Agent Tasks sidebar from the Room header when running and persists the pinned preference", async () => {
    window.localStorage.clear();
    const runtime = surfaceRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
      failed_room_ids: [],
      running_room_ids: ["room-dm-codex"],
    }));
    await renderRoomSurface("room-dm-codex", "", runtime);

    const toggle = await screen.findByTestId("room-header-task-sidebar-toggle");
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    expect(await screen.findByTestId("agent-task-sidebar-panel")).toBeVisible();
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(
      window.localStorage.getItem(
        "linger.agent-task-sidebar.pinned.v1:account-jenny",
      ),
    ).toBe("1");

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(toggle).toHaveAttribute("aria-pressed", "false"),
    );
    expect(
      window.localStorage.getItem(
        "linger.agent-task-sidebar.pinned.v1:account-jenny",
      ),
    ).toBe("0");
  });

  it("keeps Simple mode header overflow strictly leaner than Expert mode and places Copy Room link before Lifecycle in Group Rooms", async () => {
    const runtime = surfaceRuntime();
    // 1. Check Group Room ordering: Copy Room link appears strictly before Archive/Delete.
    await renderRoomSurface("room-all", "", runtime);
    fireEvent.click(
      await screen.findByRole("button", {
        name: translate(roomListMessages.moreActions, { name: "all" }),
      }),
    );
    const groupMenu = screen.getByRole("menu", {
      name: translate(roomListMessages.moreActions, { name: "all" }),
    });
    const groupItems = within(groupMenu).getAllByRole("menuitem");
    const copyIndex = groupItems.findIndex((item) =>
      item.textContent?.includes(translate(roomSurfaceMessages.copyRoomLink)),
    );
    const archiveIndex = groupItems.findIndex((item) =>
      item.textContent?.includes(
        translate(roomSurfaceMessages.archiveThisRoom),
      ),
    );
    const deleteIndex = groupItems.findIndex((item) =>
      item.textContent?.includes(translate(roomSurfaceMessages.deleteThisRoom)),
    );
    expect(copyIndex).toBeGreaterThanOrEqual(0);
    expect(archiveIndex).toBeGreaterThan(copyIndex);
    expect(deleteIndex).toBeGreaterThan(archiveIndex);
    expect(groupItems[archiveIndex]).toHaveAttribute(
      "data-voice-risk",
      "never",
    );
    expect(groupItems[deleteIndex]).toHaveAttribute("data-voice-risk", "never");
    expect(groupItems[deleteIndex]).toHaveClass("text-destructive");

    // 2. Compare Expert vs Simple item counts on Direct Agent Room (anti-inversion).
    const simpleRouter = createMemoryRouter(
      [
        {
          element: <Outlet context={{ openRoomSearch: () => {} }} />,
          path: "/t/:tenantId",
          children: [
            {
              element: <RoomSurface />,
              path: "rooms/:roomId",
              children: [{ element: <div />, path: "chat" }],
            },
          ],
        },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/room-dm-codex/chat"] },
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const simpleView = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext
            value={
              {
                busy: false,
                choose: vi.fn(),
                completed: vi.fn(),
                createRoom: vi.fn(),
                direct: true,
                explore: vi.fn(),
                inChat: true,
                invite: vi.fn(),
                markExplored: vi.fn(),
                openActions: vi.fn(),
                openSearch: vi.fn(),
                openSettings: vi.fn(),
                pending: 0,
                preview: false,
                returnToChat: vi.fn(),
                rooms: [],
                setRequest: vi.fn(),
                showExplore: false,
                simple: true,
              } as unknown as React.ContextType<typeof InterfaceContext>
            }
          >
            <RouterProvider router={simpleRouter} />
          </InterfaceContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    try {
      const simpleMore = await within(simpleView.container).findByRole(
        "button",
        {
          name: translate(roomListMessages.moreActions, { name: "Codex" }),
        },
      );
      fireEvent.click(simpleMore);
      const simpleMenu = screen.getByRole("menu", {
        name: translate(roomListMessages.moreActions, { name: "Codex" }),
      });
      const simpleItems = within(simpleMenu).getAllByRole("menuitem");
      // Everyday mode (3 items: Search, Copy link, Do Not Disturb) omits the
      // duplicate right-workspace toggle while the dedicated SidebarRightIcon button sits beside "...".
      expect(simpleItems).toHaveLength(3);
      expect(
        within(simpleMenu).queryByRole("menuitem", {
          name: translate(roomSurfaceMessages.openRightWorkspace),
        }),
      ).toBeNull();
      expect(
        within(simpleMenu).getByRole("menuitem", {
          name: translate(roomSurfaceMessages.doNotDisturbSettings),
        }),
      ).toBeVisible();
      expect(
        within(simpleView.container).queryByTestId("side-chat-strip"),
      ).toBeNull();
      expect(
        simpleView.container.querySelector("[data-history-rail-header-slot]"),
      ).toBeNull();
    } finally {
      simpleView.unmount();
    }
  });

  it("keeps the Room usable when the identity actors payload is null", async () => {
    const runtime = surfaceRuntime();
    runtime.server.on("GET", "/v0/me", () => ({
      ...runtime.seed.identity,
      actors: null as never,
    }));

    await renderRoomSurface("room-all", "", runtime);

    expect(await screen.findByRole("main", { name: "Room all" })).toBeVisible();
  });

  it("hides SideChatStrip on main chats in Everyday Mode while keeping it mounted inside a side-chat room", async () => {
    const runtime = surfaceRuntime();
    const sideChatItem = {
      archived_at: undefined,
      created_at: "2026-12-20T00:00:00Z",
      id: "room_sc_active",
      latest_message_at: "2026-12-20T00:05:00Z",
      latest_room_seq: 2,
      read_through_room_seq: 2,
      side_chat_kind: "standard" as const,
      side_chat_of_room_id: "room-dm-codex",
      tenant_id: "tenant-northstar",
      title: "Branch task",
      unread_message_count: 0,
      updated_at: "2026-12-20T00:05:00Z",
    };
    runtime.server.on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
      items: [sideChatItem],
    }));

    const simpleValue = {
      busy: false,
      choose: vi.fn(),
      completed: vi.fn(),
      createRoom: vi.fn(),
      direct: true,
      explore: vi.fn(),
      inChat: true,
      invite: vi.fn(),
      markExplored: vi.fn(),
      openActions: vi.fn(),
      openSearch: vi.fn(),
      openSettings: vi.fn(),
      pending: 0,
      preview: false,
      returnToChat: vi.fn(),
      rooms: [],
      setRequest: vi.fn(),
      showExplore: false,
      simple: true,
    } as unknown as React.ContextType<typeof InterfaceContext>;

    // 1. Main direct chat in Everyday Mode: SideChatStrip is NOT mounted.
    const mainRouter = createMemoryRouter(
      [
        {
          element: <Outlet context={{ openRoomSearch: () => {} }} />,
          path: "/t/:tenantId",
          children: [
            {
              element: <RoomSurface />,
              path: "rooms/:roomId",
              children: [{ element: <div />, path: "chat" }],
            },
          ],
        },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/room-dm-codex/chat"] },
    );
    const mainView = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext value={simpleValue}>
            <RouterProvider router={mainRouter} />
          </InterfaceContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    try {
      expect(
        await within(mainView.container).findByRole("main", {
          name: "Room Codex",
        }),
      ).toBeVisible();
      expect(
        within(mainView.container).queryByTestId("side-chat-strip"),
      ).toBeNull();
    } finally {
      mainView.unmount();
      mainRouter.dispose();
    }

    // 2. Inside a Side Chat room in Everyday Mode: SideChatStrip stays mounted for parent navigation.
    const baseRoom = await teamHubData(
      runtime.client.api.GET("/v0/rooms/{roomId}", {
        params: { path: { roomId: "room-dm-codex" } },
      }),
    );
    const baseMembers = await teamHubData(
      runtime.client.api.GET("/v0/rooms/{roomId}/members", {
        params: { path: { roomId: "room-dm-codex" } },
      }),
    );
    runtime.server.on("GET", "/v0/rooms/{roomId}", () => ({
      ...baseRoom,
      id: "room_sc_active",
      name: "Branch task",
      side_chat_of_room_id: "room-dm-codex",
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
      ...baseMembers,
      items: baseMembers.items.map((member) => ({
        ...member,
        room_id: "room_sc_active",
      })),
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
      items: [],
      page: { has_more: false },
      snapshot_room_seq: 0,
    }));
    const sideRouter = createMemoryRouter(
      [
        {
          element: <Outlet context={{ openRoomSearch: () => {} }} />,
          path: "/t/:tenantId",
          children: [
            {
              element: <RoomSurface />,
              path: "rooms/:roomId",
              children: [{ element: <div />, path: "chat" }],
            },
          ],
        },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/room_sc_active/chat"] },
    );
    const sideView = render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext value={simpleValue}>
            <RouterProvider router={sideRouter} />
          </InterfaceContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    try {
      expect(
        await within(sideView.container).findByTestId("side-chat-strip"),
      ).toBeVisible();
    } finally {
      sideView.unmount();
      sideRouter.dispose();
    }
  });

  it("keeps Pinned messages hidden when empty, surfaces the header trigger on desktop when pins exist, and folds it into More on compact headers", async () => {
    const pinnedMessage: TeamHubMessage = {
      attachments: [],
      author: {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human",
        tenant_id: "tenant-northstar",
      },
      created_at: "2026-10-10T08:00:00.000Z",
      id: "msg-pinned-1",
      message_kind: "conversation",
      raw_message: "Release checklist is pinned.",
      room_id: "room-all",
      room_seq: 1,
      segments: [{ content: "Release checklist is pinned.", type: "text" }],
      tenant_id: "tenant-northstar",
    };

    const desktopGeometry = mockRoomHeaderWidth(900);
    try {
      const runtime = surfaceRuntime();
      runtime.server.on("GET", "/v0/rooms/{roomId}/pins", () => ({
        items: [
          {
            message: pinnedMessage,
            pinned_at: "2026-10-10T08:00:00.000Z",
            pinned_by_actor_id: "actor-jenny",
          },
        ],
      }));
      await renderRoomSurface("room-all", "", runtime);
      expect(
        await screen.findByTestId("pinned-messages-count"),
      ).toHaveTextContent("1");
      expect(
        screen.getByRole("button", { name: "Pinned messages" }),
      ).toBeVisible();
      fireEvent.click(
        screen.getByRole("button", {
          name: translate(roomListMessages.moreActions, { name: "all" }),
        }),
      );
      expect(
        screen.queryByRole("menuitem", { name: "Pinned messages (1)" }),
      ).toBeNull();
    } finally {
      desktopGeometry.mockRestore();
    }

    cleanup();
    const compactGeometry = mockRoomHeaderWidth(320);
    try {
      const runtime = surfaceRuntime();
      runtime.server.on("GET", "/v0/rooms/{roomId}/pins", () => ({
        items: [
          {
            message: pinnedMessage,
            pinned_at: "2026-10-10T08:00:00.000Z",
            pinned_by_actor_id: "actor-jenny",
          },
        ],
      }));
      await renderRoomSurface("room-all", "", runtime);
      const header = await screen.findByRole("banner");
      await waitFor(() => {
        expect(
          within(header).queryByRole("button", { name: "Pinned messages" }),
        ).toBeNull();
      });
      fireEvent.click(
        within(header).getByRole("button", {
          name: translate(roomListMessages.moreActions, { name: "all" }),
        }),
      );
      expect(
        await screen.findByRole("menuitem", { name: "Pinned messages (1)" }),
      ).toBeVisible();
    } finally {
      compactGeometry.mockRestore();
    }
  });
});

function listenForRecentOpens(runtime: TestTeamHubRuntime) {
  const recordOpen = vi.fn(() => new Response(null, { status: 204 }));
  runtime.server.on(
    "POST",
    "/v0/documents/{documentId}/recent-open",
    recordOpen,
  );
  return recordOpen;
}

async function openPanelLauncher() {
  const room = await screen.findByRole("main", { name: "Room all" });
  fireEvent.click(within(room).getByRole("button", { name: "Show sidebar" }));
  return screen.findByRole("complementary", { name: "Panel sidebar" });
}

async function renderRoomSurface(
  roomId = "room-all",
  search = "",
  runtime: TeamHubRuntime = surfaceRuntime(),
  roomElement = <div />,
  openRoomSearch: (room: SearchRoomScope) => void = () => {},
) {
  const router = createMemoryRouter(
    [
      {
        element: <Outlet context={{ openRoomSearch }} />,
        path: "/t/:tenantId",
        children: [
          // Deleting a Room navigates here. Without the destination the
          // surface stayed mounted over a Room the runtime had already
          // removed and re-read it, which surfaced as an unhandled
          // "Room is unavailable" under the default ErrorBoundary.
          { element: <div>Rooms</div>, path: "rooms" },
          {
            element: <RoomSurface />,
            path: "rooms/:roomId",
            children: [
              { element: roomElement, path: "chat" },
              { element: roomElement, path: "files" },
              ...[
                "add-document",
                "hand-off",
                "how-work-moves",
                "steer",
                "step-out",
                "who-manages",
                "working",
              ].map((path) => ({ element: <div>{path}</div>, path })),
            ],
          },
        ],
      },
    ],
    { initialEntries: [`/t/tenant-northstar/rooms/${roomId}/chat${search}`] },
  );

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  // Loading what RoomSurface suspends on before rendering skips React's
  // Suspense reveal throttle, which otherwise costs every test a fixed delay.
  // A failed load stays in the cache so RoomSurface surfaces it as before.
  const tenantId = "tenant-northstar";
  await Promise.all([
    queryClient.ensureQueryData(
      roomQueryOptions(runtime.client, tenantId, roomId),
    ),
    queryClient.ensureQueryData(
      roomMembersQueryOptions(runtime.client, tenantId, roomId),
    ),
    queryClient.ensureInfiniteQueryData(
      roomMessagesInfiniteQueryOptions(runtime.client, tenantId, roomId),
    ),
    queryClient.ensureQueryData(teamHubIdentityQueryOptions(runtime.client)),
  ]).catch(() => undefined);
  // The panel sidebar also suspends on these. They are not awaited so a test
  // that holds one back still sees the sidebar's loading state.
  void queryClient.prefetchQuery(
    tenantActorsQueryOptions(runtime.client, tenantId),
  );
  void queryClient.prefetchQuery(
    roomDocumentsQueryOptions(runtime.client, tenantId, roomId),
  );

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  return router;
}

async function authenticatedFixtureRuntime() {
  const runtime = surfaceRuntime();

  return runtime;
}

function readAgentAvailability(runtime: TestTeamHubRuntime) {
  return teamHubData(
    runtime.client.api.GET("/v0/tenants/{tenantId}/agent-availability", {
      params: { path: { tenantId: "tenant-northstar" } },
    }),
  );
}

function surfaceRuntime() {
  const runtime = createTestTeamHubRuntime();
  acceptRoomMessages(runtime);
  acceptTenantAgentUpdates(runtime);
  return runtime;
}
