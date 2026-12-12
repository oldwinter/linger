import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";

import { RoomNavigation } from "./room-navigation";
import { teamHubData } from "@/features/teamhub/teamhub-api";

describe("Room navigation", () => {
  // The Room list is a lazy chunk and most tests query it synchronously, so
  // load it once before any test regardless of the order they run in.
  beforeAll(async () => {
    renderNavigation(await navigationFixture(), new QueryClient());
    await screen.findByRole("navigation", { name: "Room navigation" });
    cleanup();
  });

  it("opens the mobile navigation in one dialog with one close action", async () => {
    const matchMedia = window.matchMedia.bind(window);
    const viewport = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) => ({
        ...matchMedia(query),
        matches: query === "(width < 48rem)",
      }));
    try {
      const fixture = await navigationFixture();
      renderNavigation(fixture, new QueryClient());
      const dialog = screen.getByRole("dialog", { name: "Room navigation" });
      expect(
        within(dialog).getByRole("navigation", {
          name: "Primary navigation",
        }),
      ).toBeVisible();
      expect(
        await within(dialog).findByRole("navigation", {
          name: "Room navigation",
        }),
      ).toBeVisible();
      expect(
        within(dialog).getAllByRole("button", {
          name: "Close Room navigation",
        }),
      ).toHaveLength(1);
      expect(
        within(dialog).getByRole("link", { name: fixture.rooms[0]!.name }),
      ).toHaveAttribute("aria-current", "page");
    } finally {
      viewport.mockRestore();
    }
  });

  it("opens the Room list at the threads sidebar width and preserves resize preferences", async () => {
    const fixture = await navigationFixture();
    const key = `linger:room-list-width:${fixture.tenant.id}`;
    localStorage.removeItem(key);
    renderNavigation(fixture, new QueryClient());
    const resize = screen.getByRole("separator", {
      name: "Resize Chat navigation",
    });
    expect(resize).toHaveAttribute("aria-valuenow", "380");
    fireEvent.keyDown(resize, { key: "ArrowRight" });
    expect(resize).toHaveAttribute("aria-valuenow", "388");
    expect(localStorage.getItem(key)).toBe("388");
    fireEvent.doubleClick(resize);
    expect(resize).toHaveAttribute("aria-valuenow", "380");
    const workspace = screen.getByRole("link", {
      name: "Library",
    });
    expect(workspace).toHaveAttribute("title", "Library");
    expect(
      workspace.querySelector(".primary-navigation-label"),
    ).toHaveTextContent("Library");
    localStorage.removeItem(key);
  });

  it("loads activity once for the Room list", async () => {
    const fixture = await navigationFixture();
    const read = vi.fn(() => ({
      failed_room_ids: [],
      running_room_ids: [fixture.rooms[0]!.id],
    }));
    fixture.runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/room-activity",
      read,
    );
    renderNavigation(fixture, new QueryClient());
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "Agent working" })).toBeVisible(),
    );
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("keeps the primary rail free of Search on Room routes and opens search from the top bar and Room navigation", async () => {
    const fixture = await navigationFixture();
    const onOpenSearch = vi.fn();
    const topBarHost = document.createElement("div");
    document.body.appendChild(topBarHost);
    try {
      renderNavigation(
        fixture,
        new QueryClient(),
        undefined,
        undefined,
        onOpenSearch,
        undefined,
        topBarHost,
      );
      const primary = screen.getByRole("navigation", {
        name: "Primary navigation",
      });
      const navigation = screen.getByRole("navigation", {
        name: "Room navigation",
      });
      expect(
        within(primary).queryByRole("button", { name: "Search" }),
      ).toBeNull();

      const topBarSearch = within(topBarHost).getByTestId(
        "topbar-search-button",
      );
      expect(topBarSearch).toHaveAttribute(
        "aria-keyshortcuts",
        "Control+k Meta+k",
      );
      expect(topBarSearch).toHaveAttribute(
        "title",
        expect.stringMatching(/Search \((⌘K|Ctrl K)\)/),
      );
      expect(topBarSearch.querySelector("kbd")).toHaveTextContent(/⌘K|Ctrl K/);
      fireEvent.click(topBarSearch);
      expect(onOpenSearch).toHaveBeenCalledTimes(1);

      const search = within(navigation).getByRole("button", { name: "Search" });
      expect(search).toHaveAttribute("aria-keyshortcuts", "Control+k Meta+k");
      expect(search).toHaveAttribute(
        "title",
        expect.stringMatching(/Search \((⌘K|Ctrl K)\)/),
      );
      fireEvent.click(search);
      expect(onOpenSearch).toHaveBeenCalledTimes(2);
      expect(
        within(primary)
          .getAllByRole("link")
          .map((link) => link.getAttribute("aria-label")),
      ).toEqual([
        "Messages",
        "Library",
        "Pulse",
        "Wiki",
        "Dashboard",
        "Connectors",
      ]);
      expect(
        within(navigation).getByRole("button", { name: "Pocket Notes" }),
      ).toBeVisible();
    } finally {
      topBarHost.remove();
    }
  });

  it("keeps the mobile drawer Search trigger on non-Room routes and exposes Search in the web top bar", async () => {
    const fixture = await navigationFixture();
    const onOpenSearch = vi.fn();
    const topBarHost = document.createElement("div");
    document.body.appendChild(topBarHost);
    try {
      renderNavigation(
        fixture,
        new QueryClient(),
        `/t/${fixture.tenant.id}/apps`,
        undefined,
        onOpenSearch,
        undefined,
        topBarHost,
      );
      const primary = screen.getByRole("navigation", {
        name: "Primary navigation",
      });
      const railSearch = within(primary).getByRole("button", {
        name: "Search",
      });
      expect(railSearch).toBeVisible();
      expect(railSearch.querySelector("kbd")).toHaveTextContent(/⌘K|Ctrl K/);
      fireEvent.click(railSearch);
      expect(onOpenSearch).toHaveBeenCalledTimes(1);

      const topBarSearch = within(topBarHost).getByTestId(
        "topbar-search-button",
      );
      fireEvent.click(topBarSearch);
      expect(onOpenSearch).toHaveBeenCalledTimes(2);
    } finally {
      topBarHost.remove();
    }
  });

  it("toggles the primary sidebar without changing the current Room", async () => {
    const fixture = await navigationFixture();
    renderNavigation(fixture, new QueryClient());
    const pathname = screen.getByTestId("location").textContent;
    // Collapsed, the corner shows the brand; hovering reveals the toggle.
    const expand = screen.getByRole("button", { name: "Expand sidebar" });
    expect(
      expand.querySelector(".primary-navigation-toggle-logo"),
    ).not.toBeNull();
    expect(
      expand.querySelector(".primary-navigation-toggle-glyph svg"),
    ).not.toBeNull();
    fireEvent.click(expand);
    expect(
      screen.getByRole("button", { name: "Collapse sidebar" }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(
      screen
        .getByRole("button", { name: "Collapse sidebar" })
        .querySelector(".primary-navigation-toggle-logo"),
    ).toBeNull();
    expect(
      screen.getByRole("navigation", { name: "Room navigation" }),
    ).toBeVisible();
    expect(
      screen.getByRole("separator", { name: "Resize Chat navigation" }),
    ).toBeVisible();
    const header = screen.getByRole("button", {
      name: "Collapse sidebar",
    }).parentElement;
    expect(header).toContainElement(
      screen.getByRole("img", { name: "LingerX" }),
    );
    expect(screen.getByTestId("location")).toHaveTextContent(pathname);
    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(
      screen.getByRole("navigation", { name: "Room navigation" }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: fixture.rooms[0]!.name }),
    ).toHaveAttribute("aria-current", "page");
  });

  it("keeps the web rail in the desktop app and lets the Chat list collapse", async () => {
    const desktop = window as { lingerDesktop?: unknown };
    desktop.lingerDesktop = {};
    try {
      const fixture = await navigationFixture();
      renderNavigation(fixture, new QueryClient());
      expect(
        screen.getByRole("button", { name: "Expand sidebar" }),
      ).toBeVisible();
      const links = within(
        screen.getByRole("navigation", { name: "Primary navigation" }),
      ).getAllByRole("link");
      // Icons only; each full name appears under the pointer, as on the web.
      expect(
        links.map((link) =>
          link.querySelector(".primary-navigation-label")?.textContent?.trim(),
        ),
      ).toEqual([
        "Messages",
        "Library",
        "Pulse",
        "Wiki",
        "Dashboard",
        "Connectors",
      ]);
      const toolbar = await screen.findByRole("toolbar", {
        name: "Message actions",
      });
      // Desktop removes the redundant top-left "Messages" heading in favor of a
      // leading inert spacer under the persistent fixed-anchor toggle button.
      expect(within(toolbar).queryByText("Messages")).toBeNull();
      const headerToggleSlot = toolbar.querySelector(
        "[data-chat-list-toggle-slot]",
      );
      expect(headerToggleSlot).not.toBeNull();
      expect(headerToggleSlot).toHaveAttribute("data-desktop-no-drag");
      // Desktop moves Search into the unified top controls beside Back/Forward
      // and removes it from both the primary rail and the Room list row.
      expect(
        within(
          screen.getByRole("navigation", { name: "Room navigation" }),
        ).queryByRole("button", { name: "Search" }),
      ).toBeNull();
      expect(
        within(
          screen.getByRole("navigation", { name: "Primary navigation" }),
        ).queryByRole("button", { name: "Search" }),
      ).toBeNull();
      expect(screen.getByTestId("topbar-search-button")).toBeVisible();
      const toggle = screen.getByTestId("chat-list-toggle");
      // Even without a shell portal host, the toggle renders after both
      // sidebar drag regions so Chromium's DOM-order draggable region pass
      // never covers it with an earlier no-drag/later drag conflict.
      const primaryDragCap = document.querySelector(
        ".app-primary-navigation-drag-cap",
      );
      expect(primaryDragCap).not.toBeNull();
      expect(
        primaryDragCap!.compareDocumentPosition(toggle) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        toolbar.compareDocumentPosition(toggle) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(toggle).toHaveAccessibleName("Hide Chat list");
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      toggle.focus();
      fireEvent.click(toggle);
      // Same persistent button stays mounted and keeps focus without jumping into the rail.
      const collapsedToggle = screen.getByTestId("chat-list-toggle");
      expect(collapsedToggle).toBe(toggle);
      expect(collapsedToggle).toHaveAccessibleName("Show Chat list");
      expect(collapsedToggle).toHaveAttribute("aria-expanded", "false");
      expect(document.activeElement).toBe(toggle);
      expect(
        document.querySelector(".primary-navigation-list-toggle"),
      ).toBeNull();
      const viewport = document.querySelector(".secondary-navigation-viewport");
      expect(viewport).toHaveAttribute("data-open", "false");
      expect(viewport).toHaveAttribute("inert");
      const exitEvent = new Event("transitionend", { bubbles: true });
      Object.defineProperty(exitEvent, "propertyName", {
        value: "margin-left",
      });
      fireEvent(viewport!, exitEvent);
      expect(
        screen.queryByRole("navigation", { name: "Room navigation" }),
      ).toBeNull();
      fireEvent.click(collapsedToggle);
      expect(
        await screen.findByRole("navigation", { name: "Room navigation" }),
      ).toBeVisible();
      await waitFor(() =>
        expect(
          document.querySelector(".secondary-navigation-viewport"),
        ).toHaveAttribute("data-open", "true"),
      );
      expect(
        document.querySelector(".secondary-navigation-viewport"),
      ).not.toHaveAttribute("inert");
      expect(screen.getByTestId("chat-list-toggle")).toBe(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
    } finally {
      delete desktop.lingerDesktop;
    }
  });

  it("expands from a pre-collapsed desktop state and handles rapid toggling without losing focus or getting stuck inert", async () => {
    const desktop = window as { lingerDesktop?: unknown };
    desktop.lingerDesktop = {};
    const fixture = await navigationFixture();
    const storageKey = `linger:desktop-list-collapsed:chats:${fixture.tenant.id}`;
    localStorage.setItem(storageKey, "1");
    try {
      renderNavigation(fixture, new QueryClient());

      const toggle = screen.getByTestId("chat-list-toggle");
      expect(toggle).toHaveAccessibleName("Show Chat list");
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(
        screen.queryByRole("navigation", { name: "Room navigation" }),
      ).toBeNull();

      toggle.focus();
      fireEvent.click(toggle);

      expect(localStorage.getItem(storageKey)).toBeNull();
      expect(toggle).toHaveAccessibleName("Hide Chat list");
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(document.activeElement).toBe(toggle);
      expect(
        await screen.findByRole("navigation", { name: "Room navigation" }),
      ).toBeVisible();
      await waitFor(() =>
        expect(
          document.querySelector(".secondary-navigation-viewport"),
        ).toHaveAttribute("data-open", "true"),
      );
      expect(
        document.querySelector(".secondary-navigation-viewport"),
      ).not.toHaveAttribute("inert");

      // Rapid collapse -> expand -> collapse -> expand keeps state and focus aligned.
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByTestId("chat-list-toggle")).toBe(toggle);
      expect(document.activeElement).toBe(toggle);
      await waitFor(() =>
        expect(
          document.querySelector(".secondary-navigation-viewport"),
        ).toHaveAttribute("data-open", "true"),
      );
      expect(
        document.querySelector(".secondary-navigation-viewport"),
      ).not.toHaveAttribute("inert");
    } finally {
      localStorage.removeItem(storageKey);
      delete desktop.lingerDesktop;
    }
  });

  it("shows fixture unread projections without creating another activity surface", async () => {
    const fixture = await navigationFixture();

    renderNavigation(fixture, new QueryClient());

    expect(screen.getByLabelText("1 unread mention")).toBeVisible();
    expect(screen.getAllByLabelText("1 unread message")).toHaveLength(1);
  });

  it("does not clear authoritative unread state from navigation alone", async () => {
    const fixture = await navigationFixture();

    renderNavigation(fixture, new QueryClient());

    // The away recap repeats these Room names above the list; both its rows and
    // the Room rows navigate, so scope these clicks to the Room list itself.
    const messages = () =>
      screen.getByRole("heading", { name: "Messages" }).closest("section")!;
    fireEvent.click(
      within(messages()).getByRole("link", { name: /gtm-launch/ }),
    );
    expect(screen.getByLabelText("1 unread mention")).toBeVisible();
    expect(screen.getAllByLabelText("1 unread message")).toHaveLength(1);
    fireEvent.click(within(messages()).getByRole("link", { name: /^all$/ }));
    expect(screen.getByLabelText("1 unread mention")).toBeVisible();
    expect(screen.getAllByLabelText("1 unread message")).toHaveLength(1);
  });

  it("renders Direct Rooms under Chats", async () => {
    const fixture = await navigationFixture();

    renderNavigation(fixture, new QueryClient());

    expect(screen.getByRole("heading", { name: "Messages" })).toBeVisible();
    const messages = screen
      .getByRole("heading", { name: "Messages" })
      .closest("section")!;
    expect(within(messages).getByRole("link", { name: /Codex/ })).toBeVisible();
  });

  it("pins Another Me as its own card above the Chats list", async () => {
    const fixture = await navigationFixture();
    const anotherMe = await teamHubData(
      fixture.runtime.client.api.GET("/v0/tenants/{tenantId}/another-me", {
        params: { path: { tenantId: fixture.tenant.id } },
      }),
    );
    const anotherMeRoom = fixture.rooms.find(
      (room) => room.id === anotherMe.room_id,
    );
    if (!anotherMeRoom) throw new Error("Fixture Another Me Room is missing");

    renderNavigation(fixture, new QueryClient(), undefined, anotherMe.room_id);

    const agentsSection = screen
      .getByRole("heading", { name: "Messages" })
      .closest("section")!;
    const anotherMeLabel = `${anotherMeRoom.direct_peer!.display_name} chat`;
    const card = screen.getByRole("link", { name: anotherMeLabel });
    expect(
      within(agentsSection).queryByRole("link", { name: anotherMeLabel }),
    ).toBeNull();
    expect(
      card.compareDocumentPosition(agentsSection) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(card.closest(".another-me-card")).not.toBeNull();
    expect(card).toHaveAttribute(
      "href",
      `/t/${fixture.tenant.id}/rooms/${anotherMeRoom.id}/chat`,
    );
    expect(
      screen.getByText(anotherMeRoom.direct_peer!.display_name),
    ).toBeVisible();
  });

  it("keeps Account identity and actions out of Room navigation", async () => {
    const fixture = await navigationFixture();

    renderNavigation(fixture, new QueryClient());

    expect(screen.queryByText("Jenny Bin")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("menu", { name: "Account actions" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Log out" }),
    ).not.toBeInTheDocument();
  });

  it.each(["Messages", "Library"])(
    "keeps %s selection free of a dark background or selectable glyph",
    async (label) => {
      const fixture = await navigationFixture();
      const pathname =
        label === "Library"
          ? `/t/${fixture.tenant.id}/library`
          : `/t/${fixture.tenant.id}/rooms/${fixture.rooms[0]!.id}/chat`;
      renderNavigation(fixture, new QueryClient(), pathname);
      const link = screen.getByRole("link", { name: label });
      expect(link).toHaveAttribute("aria-current", "page");
      expect(link).toHaveClass("select-none", "text-app-ink");
      expect(link).not.toHaveClass("bg-black/5");
      const glyph = link.querySelector("svg.room-rail-glyph");
      expect(glyph).toHaveClass("pointer-events-none");
      expect(glyph).toHaveAttribute("aria-hidden", "true");
    },
  );

  it("draws a Hugeicons glyph for every product rail destination", async () => {
    const fixture = await navigationFixture();

    renderNavigation(
      fixture,
      new QueryClient(),
      `/t/${fixture.tenant.id}/rooms/${fixture.rooms[0]!.id}/chat`,
      undefined,
    );

    expect(
      within(
        screen.getByRole("navigation", { name: "Primary navigation" }),
      ).getAllByRole("link"),
    ).toHaveLength(6);
    for (const label of [
      "Messages",
      "Library",
      "Pulse",
      "Wiki",
      "Dashboard",
      "Connectors",
    ]) {
      const link = screen.getByRole("link", { name: label });
      expect(link).toHaveAttribute("title", label);
      expect(link.querySelector("svg.room-rail-glyph")).not.toBeNull();
    }
    const moreTrigger = within(
      screen.getByRole("navigation", { name: "Primary navigation" }),
    ).getByRole("button", { name: "More" });
    expect(moreTrigger.querySelector("svg.room-rail-glyph")).not.toBeNull();
  });

  it("keeps Members inside the shared primary navigation", async () => {
    const fixture = await navigationFixture();

    renderNavigation(
      fixture,
      new QueryClient(),
      `/t/${fixture.tenant.id}/apps`,
    );

    expect(
      screen.queryByRole("navigation", { name: "Room navigation" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Settings" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("navigation", { name: "Primary navigation" }),
    ).toContainElement(
      screen.getByRole("button", { name: "Account menu test slot" }),
    );
    expect(screen.getByRole("link", { name: "Connectors" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("exposes separate Workspace and Wiki destinations", async () => {
    const fixture = await navigationFixture();

    renderNavigation(fixture, new QueryClient());

    expect(screen.getByRole("link", { name: "Library" })).toHaveAttribute(
      "href",
      `/t/${fixture.tenant.id}/library`,
    );
    expect(screen.getByRole("link", { name: "Wiki" })).toHaveAttribute(
      "href",
      `/t/${fixture.tenant.id}/library/wiki`,
    );
    fireEvent.click(screen.getByRole("link", { name: "Wiki" }));
    expect(screen.getByRole("link", { name: "Wiki" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("link", { name: "Library" })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("keeps Local computers in Settings instead of primary navigation", async () => {
    const fixture = await navigationFixture();

    renderNavigation(
      fixture,
      new QueryClient(),
      `/t/${fixture.tenant.id}/computers`,
    );

    expect(
      screen.queryByRole("link", { name: "Local computers" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("navigation", { name: "Room navigation" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: /cloud/i }),
    ).not.toBeInTheDocument();
  });

  it("keeps Workspace as the Document destination without a Shared Files rail item", async () => {
    const fixture = await navigationFixture();

    renderNavigation(fixture, new QueryClient());

    expect(screen.queryByText("Shared")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Files" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Library" })).toBeVisible();
  });

  it("expands the primary rail with visible labels in the mobile drawer on non-Room routes", async () => {
    const matchMedia = window.matchMedia.bind(window);
    const viewport = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query) => ({
        ...matchMedia(query),
        matches: query === "(width < 48rem)",
      }));
    try {
      const fixture = await navigationFixture();
      renderNavigation(
        fixture,
        new QueryClient(),
        `/t/${fixture.tenant.id}/apps`,
      );
      const sidebar = screen.getByRole("complementary", {
        name: "Collaboration sidebar",
      });
      expect(sidebar).toHaveAttribute("data-expanded", "true");
      expect(sidebar).toHaveClass("w-[220px]");
      expect(
        screen.queryByRole("button", { name: /sidebar$/i }),
      ).not.toBeInTheDocument();
      expect(screen.getByText("jenny's space")).toBeVisible();
    } finally {
      viewport.mockRestore();
    }
  });

  it.each([
    ["/moments", "Pulse"],
    ["/ideas", "Pulse"],
    ["/goals", "Pulse"],
    ["/apps", "Connectors"],
    ["/work-items/wi-1", "Dashboard"],
    ["/studio", "Live Studio"],
    ["/wiki-preview", "Wiki"],
    ["/library/remembered", "Wiki"],
    ["/library/introduction", "Wiki"],
    ["/library/life", "Wiki"],
    ["/library/life/chapter-1", "Wiki"],
    ["/library/life-alchemy", "Library"],
  ])(
    "marks %s active under %s in the primary rail",
    async (suffix, activeLabel) => {
      const fixture = await navigationFixture();
      renderNavigation(
        fixture,
        new QueryClient(),
        `/t/${fixture.tenant.id}${suffix}`,
      );
      expect(screen.getByRole("link", { name: activeLabel })).toHaveAttribute(
        "aria-current",
        "page",
      );
      if (activeLabel === "Wiki") {
        expect(
          screen.getByRole("link", { name: "Library" }),
        ).not.toHaveAttribute("aria-current");
      }
      if (activeLabel === "Library") {
        expect(screen.getByRole("link", { name: "Wiki" })).not.toHaveAttribute(
          "aria-current",
        );
      }
    },
  );

  it("keeps /library/life-alchemy bound to the Library sidebar toggle rather than Wiki", async () => {
    const desktop = window as { lingerDesktop?: unknown };
    desktop.lingerDesktop = {};
    const fixture = await navigationFixture();
    const libraryKey = `linger:secondary-sidebar-collapsed:library:${fixture.tenant.id}`;
    const wikiKey = `linger:secondary-sidebar-collapsed:wiki:${fixture.tenant.id}`;
    localStorage.removeItem(libraryKey);
    localStorage.removeItem(wikiKey);
    try {
      renderNavigation(
        fixture,
        new QueryClient(),
        `/t/${fixture.tenant.id}/library/life-alchemy`,
      );
      expect(screen.getByRole("link", { name: "Library" })).toHaveAttribute(
        "aria-current",
        "page",
      );
      expect(screen.getByRole("link", { name: "Wiki" })).not.toHaveAttribute(
        "aria-current",
      );

      const toggle = screen.getByTestId("secondary-sidebar-toggle");
      expect(toggle).toHaveAttribute("data-sidebar-module", "library");
      expect(toggle).toHaveAttribute("aria-expanded", "true");

      fireEvent.keyDown(window, { key: "\\", metaKey: true });
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(localStorage.getItem(libraryKey)).toBe("1");
      expect(localStorage.getItem(wikiKey)).toBeNull();
    } finally {
      localStorage.removeItem(libraryKey);
      localStorage.removeItem(wikiKey);
      delete desktop.lingerDesktop;
    }
  });

  it("links to the Work Items Dashboard from the primary navigation rail", async () => {
    const fixture = await navigationFixture();

    renderNavigation(fixture, new QueryClient());

    const dashboardLink = screen.getByRole("link", { name: "Dashboard" });
    expect(dashboardLink).toHaveAttribute(
      "href",
      `/t/${fixture.tenant.id}/dashboard`,
    );
    fireEvent.click(dashboardLink);
    expect(dashboardLink).toHaveAttribute("aria-current", "page");
    expect(screen.getByTestId("location")).toHaveTextContent(
      `/t/${fixture.tenant.id}/dashboard`,
    );
  });

  it("opens the lazy Action Center drawer from the primary rail with live badge count", async () => {
    const fixture = await navigationFixture();
    fixture.runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/room-activity",
      () => ({
        failed_room_ids: [],
        running_room_ids: [fixture.rooms[0]!.id],
      }),
    );

    renderNavigation(fixture, new QueryClient());

    const primary = screen.getByRole("navigation", {
      name: "Primary navigation",
    });
    const trigger = await within(primary).findByRole("button", {
      name: /^Action Center/,
    });
    expect(trigger).toBeVisible();
    expect(screen.queryByTestId("action-center-drawer")).toBeNull();

    fireEvent.click(trigger);
    const drawer = await screen.findByRole("dialog", { name: "Action Center" });
    expect(drawer).toBeVisible();
    expect(
      within(drawer).queryByRole("region", { name: "Active runs" }),
    ).toBeNull();
    fireEvent.click(within(drawer).getByRole("tab", { name: /Running/ }));
    expect(
      within(drawer).getByRole("region", { name: "Active runs" }),
    ).toBeVisible();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByTestId("action-center-drawer")).toBeNull(),
    );
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("keeps Action Center activity badge alive off /rooms with Mobile V3 urgency split", async () => {
    const fixture = await navigationFixture();
    const parent = fixture.rooms[0]!;
    const activeThread = {
      ...parent,
      id: "room-thread-live",
      kind: "thread" as const,
      name: "Live deploy thread",
      parent_room_id: parent.id,
      root_message_id: "msg-root-1",
      unread_mention_count: 0,
      unread_message_count: 0,
    };
    fixture.rooms = [...fixture.rooms, activeThread];
    fixture.runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/room-activity",
      () => ({
        failed_room_ids: [],
        running_room_ids: [activeThread.id],
      }),
    );

    // Render on Library (off /rooms) — red numeric badge reflects strictly needs-you (1),
    // while aria-label/tooltip also communicates the 1 running thread.
    renderNavigation(
      fixture,
      new QueryClient(),
      `/t/${fixture.tenant.id}/library`,
    );

    const primary = screen.getByRole("navigation", {
      name: "Primary navigation",
    });
    const trigger = await within(primary).findByRole("button", {
      name: "Action Center (1, 1 running)",
    });
    expect(trigger).toBeVisible();
    expect(
      within(trigger).getByTestId("action-center-urgent-badge"),
    ).toHaveTextContent("1");
  });

  it("deduplicates rooms that appear in both needs_you inbox and live-ops mentions without double counting", async () => {
    const fixture = await navigationFixture();
    const targetRoom = fixture.rooms[0]!;
    fixture.rooms = fixture.rooms.map((room) => ({
      ...room,
      unread_mention_count: room.id === targetRoom.id ? 2 : 0,
      unread_message_count: room.id === targetRoom.id ? 2 : 0,
    }));
    fixture.runtime.server
      .on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
        failed_room_ids: [],
        running_room_ids: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 1, snoozed: 0, waiting: 0 },
        decisions: [
          {
            card: {
              card_type: "personal_notice",
              decision_id: "dec-dedup-1",
              decision_owner: {
                display_name: "Jenny",
                id: fixture.runtime.seed.identity.actors[0]!.id,
                kind: "human",
              },
              intent: "decision_requested",
              kind: "runtime_permission",
              requester: {
                display_name: "Codex",
                id: "actor-codex",
                kind: "agent",
              },
              status: "pending",
              title: "Confirm action",
              version: 1,
            },
            created_at: "2026-12-04T10:00:00Z",
            decision_id: "dec-dedup-1",
            message_id: "msg-dedup-1",
            room_id: targetRoom.id,
            room_kind: "room",
            room_member_decision_allowed: false,
            room_name: targetRoom.name,
            snoozed: false,
          },
        ],
        generated_at: "2026-12-04T10:01:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    renderNavigation(fixture, new QueryClient());

    const primary = screen.getByRole("navigation", {
      name: "Primary navigation",
    });
    // Room has both a pending decision and 2 unread mentions; total badge must stay 1, not 2.
    await waitFor(() =>
      expect(
        within(primary).getByRole("button", { name: "Action Center (1)" }),
      ).toBeVisible(),
    );
  });

  it("shows red numeric badge strictly for needs-you items and a calm pulsing dot for passive running work", async () => {
    const fixture = await navigationFixture();
    const runningRoom = fixture.rooms[0]!;
    const failedRoom = fixture.rooms[1]!;
    fixture.rooms = fixture.rooms.map((room) => ({
      ...room,
      unread_mention_count: 0,
      unread_message_count: 0,
    }));
    fixture.runtime.server
      .on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
        failed_room_ids: [failedRoom.id],
        running_room_ids: [runningRoom.id],
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-04T10:01:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    renderNavigation(fixture, new QueryClient());

    const primary = screen.getByRole("navigation", {
      name: "Primary navigation",
    });
    // Red numeric badge counts ONLY needs-you (1 failed room), never passive running rooms.
    const failedTrigger = await within(primary).findByRole("button", {
      name: "Action Center (1, 1 running)",
    });
    const failedBadge = within(failedTrigger).getByTestId(
      "action-center-urgent-badge",
    );
    expect(failedBadge).toHaveTextContent("1");
    expect(failedBadge.className).toContain("bg-(--app-unread)");
    expect(failedBadge.className).not.toContain("bg-app-info");

    // Also verify unread mentions + running shows red "1" for mentions only (matching Needs you tab 1:1).
    cleanup();
    const mentionFixture = await navigationFixture();
    const mentionRunning = mentionFixture.rooms[0]!;
    const mentionRoom = mentionFixture.rooms[1]!;
    mentionFixture.rooms = mentionFixture.rooms.map((room) => ({
      ...room,
      unread_mention_count: room.id === mentionRoom.id ? 1 : 0,
      unread_message_count: room.id === mentionRoom.id ? 1 : 0,
    }));
    mentionFixture.runtime.server
      .on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
        failed_room_ids: [],
        running_room_ids: [mentionRunning.id],
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-04T10:01:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    renderNavigation(mentionFixture, new QueryClient());
    const mentionPrimary = screen.getByRole("navigation", {
      name: "Primary navigation",
    });
    const mentionTrigger = await within(mentionPrimary).findByRole("button", {
      name: "Action Center (1, 1 running)",
    });
    const mentionBadge = within(mentionTrigger).getByTestId(
      "action-center-urgent-badge",
    );
    expect(mentionBadge).toHaveTextContent("1");
    expect(mentionBadge.className).toContain("bg-(--app-unread)");

    // When ONLY passive running rooms exist (0 needs-you), render a calm pulsing dot with no numeric badge.
    cleanup();
    const calmFixture = await navigationFixture();
    calmFixture.rooms = calmFixture.rooms.map((room) => ({
      ...room,
      unread_mention_count: 0,
      unread_message_count: 0,
    }));
    calmFixture.runtime.server
      .on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
        failed_room_ids: [],
        running_room_ids: [calmFixture.rooms[0]!.id],
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-04T10:01:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    renderNavigation(calmFixture, new QueryClient());
    const calmPrimary = screen.getByRole("navigation", {
      name: "Primary navigation",
    });
    const calmTrigger = await within(calmPrimary).findByRole("button", {
      name: "Action Center (1 running)",
    });
    expect(
      within(calmTrigger).queryByTestId("action-center-urgent-badge"),
    ).toBeNull();
    const calmDot = within(calmTrigger).getByTestId(
      "action-center-running-dot",
    );
    expect(calmDot).toHaveTextContent("");
    expect(calmDot.className).toContain("bg-app-info");
    expect(calmDot.className).toContain("motion-safe:animate-pulse");
  });

  it("shows a calm pulsing dot for passive running_tasks, smart-lands directly on the Running tab, and tracks recently completed tasks off /rooms", async () => {
    const fixture = await navigationFixture();
    const originRoom = fixture.rooms[0]!;
    fixture.rooms = fixture.rooms.map((room) => ({
      ...room,
      unread_mention_count: 0,
      unread_message_count: 0,
    }));
    let runningTasksPayload = [
      {
        assignee_agent_id: "actor-specialist",
        assignee_name: "UX Reviewer",
        latest_summary: "Inspecting layout tokens",
        origin_room_id: originRoom.id,
        started_at: "2026-12-04T10:00:00Z",
        status: "running" as const,
        task_id: "task-bg-1",
        title: "Audit sidebar hierarchy",
        work_item_id: "task-bg-1",
      },
    ];
    fixture.runtime.server
      .on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
        failed_room_ids: [],
        running_room_ids: [],
        running_tasks: runningTasksPayload,
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-04T10:01:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    const queryClient = new QueryClient();
    renderNavigation(fixture, queryClient, `/t/${fixture.tenant.id}/library`);

    const primary = screen.getByRole("navigation", {
      name: "Primary navigation",
    });
    const trigger = await within(primary).findByRole("button", {
      name: "Action Center (1 running)",
    });
    expect(
      within(trigger).queryByTestId("action-center-urgent-badge"),
    ).toBeNull();
    const dot = within(trigger).getByTestId("action-center-running-dot");
    expect(dot.className).toContain("bg-app-success");
    expect(dot.className).toContain("motion-safe:animate-pulse");

    // Clicking Action Center with 0 needs-you and 1 running lands directly on the Running tab!
    fireEvent.click(trigger);
    const drawer = await screen.findByRole("dialog", { name: "Action Center" });
    expect(
      within(drawer).getByRole("tab", { name: /Running/ }),
    ).toHaveAttribute("aria-selected", "true");
    expect(within(drawer).getByText("Audit sidebar hierarchy")).toBeVisible();

    // Close drawer, let the task complete while still on Library, then reopen Running tab -> recently completed shows!
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByTestId("action-center-drawer")).toBeNull(),
    );
    runningTasksPayload = [];
    await queryClient.invalidateQueries({
      queryKey: ["teamhub", fixture.tenant.id, "room-activity"],
    });
    await waitFor(() =>
      expect(
        within(primary).getByRole("button", { name: "Action Center" }),
      ).toBeVisible(),
    );

    fireEvent.click(
      within(primary).getByRole("button", { name: "Action Center" }),
    );
    const reopened = await screen.findByRole("dialog", {
      name: "Action Center",
    });
    fireEvent.click(within(reopened).getByRole("tab", { name: /Running/ }));
    const recentlyCompleted = within(reopened).getByTestId(
      "action-center-recently-completed",
    );
    expect(recentlyCompleted).toHaveTextContent("Audit sidebar hierarchy");
  });

  it("opens Action Center directly to the targeted tab when clicking the sidebar WorkingNowStrip trigger bar", async () => {
    const fixture = await navigationFixture();
    const runningRoom = fixture.rooms[0]!;
    fixture.rooms = fixture.rooms.map((room) => ({
      ...room,
      unread_mention_count: 0,
      unread_message_count: 0,
    }));
    fixture.runtime.server
      .on("GET", "/v0/tenants/{tenantId}/room-activity", () => ({
        failed_room_ids: [],
        running_room_ids: [runningRoom.id],
      }))
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
        counts: { needs_you: 0, snoozed: 0, waiting: 0 },
        decisions: [],
        generated_at: "2026-12-04T10:01:00Z",
        herdr_terminals: [],
        waiting_work_items: [],
      }));

    renderNavigation(fixture, new QueryClient());

    const triggerBar = await screen.findByTestId("live-pulse-trigger");
    expect(triggerBar).toHaveAttribute("data-tone", "running");
    expect(triggerBar).toHaveTextContent("1 running");

    fireEvent.click(triggerBar);
    const drawer = await screen.findByRole("dialog", { name: "Action Center" });
    expect(
      within(drawer).getByRole("tab", { name: /Running/ }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      within(drawer).getByRole("region", { name: "Active runs" }),
    ).toBeVisible();
  });

  it("closes the mobile navigation drawer when opening Action Center so it is never trapped behind the modal drawer", async () => {
    const fixture = await navigationFixture();
    const onCloseMobile = vi.fn();
    renderNavigation(
      fixture,
      new QueryClient(),
      undefined,
      undefined,
      undefined,
      onCloseMobile,
    );

    const primary = screen.getByRole("navigation", {
      name: "Primary navigation",
    });
    onCloseMobile.mockClear();
    fireEvent.click(
      within(primary).getByRole("button", { name: /^Action Center/ }),
    );
    expect(onCloseMobile).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByRole("dialog", { name: "Action Center" }),
    ).toBeVisible();
  });

  it("survives malformed /inbox/needs-you responses without crashing RoomNavigation or Action Center", async () => {
    const fixture = await navigationFixture();
    fixture.runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/inbox/needs-you",
      () => ({
        counts: null,
        decisions: null,
        herdr_terminals: "invalid",
        waiting_work_items: null,
      }),
    );

    renderNavigation(fixture, new QueryClient());

    const primary = screen.getByRole("navigation", {
      name: "Primary navigation",
    });
    const trigger = within(primary).getByRole("button", {
      name: /^Action Center/,
    });
    fireEvent.click(trigger);
    expect(
      await screen.findByRole("dialog", { name: "Action Center" }),
    ).toBeVisible();
  });

  it.each([
    ["missing from", undefined],
    ["null from", null],
  ])(
    "renders RoomNavigation cleanly on a document route when document has %s",
    async (_label, fromValue) => {
      const fixture = await navigationFixture();
      fixture.runtime.server.on("GET", "/v0/documents/{documentId}", () => ({
        capabilities: { comment: true, manage: true, read: true, write: true },
        created_at: "2026-12-06T10:00:00Z",
        draft_capability: "write",
        format: "blocknote",
        ...(fromValue === undefined ? {} : { from: fromValue }),
        id: "doc-missing-from",
        owner: {
          display_name: "Jenny",
          id: "actor-jenny",
          kind: "human",
          tenant_id: fixture.tenant.id,
        },
        status: "active",
        tenant_id: fixture.tenant.id,
        title: "Standalone Doc",
        updated_at: "2026-12-06T10:00:00Z",
      }));

      renderNavigation(
        fixture,
        new QueryClient(),
        `/t/${fixture.tenant.id}/documents/doc-missing-from`,
      );

      const primary = screen.getByRole("navigation", {
        name: "Primary navigation",
      });
      await waitFor(() =>
        expect(
          within(primary).getByRole("link", { name: "Library" }),
        ).toHaveAttribute("aria-current", "page"),
      );
      expect(
        within(primary).getByRole("link", { name: "Wiki" }),
      ).not.toHaveAttribute("aria-current", "page");
    },
  );

  it("tucks non-core destinations into More, anchors hidden routes temporarily, and lets users customize order and placement", async () => {
    window.localStorage.clear();
    const fixture = await navigationFixture();
    renderNavigation(fixture, new QueryClient());

    const primary = screen.getByRole("navigation", {
      name: "Primary navigation",
    });

    // Default main rail shows core destinations while secondary apps sit in More.
    expect(
      within(primary)
        .getAllByRole("link")
        .map((link) => link.getAttribute("aria-label")),
    ).toEqual([
      "Messages",
      "Library",
      "Pulse",
      "Wiki",
      "Dashboard",
      "Connectors",
    ]);

    fireEvent.click(within(primary).getByRole("button", { name: "More" }));
    const moreMenu = screen.getByRole("menu", { name: "More" });
    expect(
      within(moreMenu).getByRole("menuitem", { name: "Bot FM & Briefing" }),
    ).toBeVisible();
    expect(
      within(moreMenu).getByRole("menuitem", { name: "Live Studio" }),
    ).toBeVisible();
    expect(
      within(moreMenu).queryByRole("menuitem", { name: "Connectors" }),
    ).toBeNull();

    // Navigating to a hidden route temporarily pins an active pill in the rail.
    fireEvent.click(
      within(moreMenu).getByRole("menuitem", { name: "Live Studio" }),
    );
    expect(screen.getByTestId("location")).toHaveTextContent(
      `/t/${fixture.tenant.id}/studio`,
    );
    const temporaryStudioLink = within(primary).getByRole("link", {
      name: "Live Studio",
    });
    expect(temporaryStudioLink).toHaveAttribute("aria-current", "page");
    expect(temporaryStudioLink).toHaveAttribute(
      "data-temporary-active",
      "true",
    );

    // Context menu hides a non-core destination from Main into More.
    fireEvent.contextMenu(within(primary).getByRole("link", { name: "Wiki" }));
    const contextMenu = screen.getByRole("menu", {
      name: "Wiki navigation actions",
    });
    fireEvent.click(
      within(contextMenu).getByRole("menuitem", { name: "Hide in More" }),
    );
    expect(within(primary).queryByRole("link", { name: "Wiki" })).toBeNull();

    // Customizer dialog pins Live Studio to Main, moves Action Center into More,
    // keeps Messages locked visible, and resets back to default.
    fireEvent.click(within(primary).getByRole("button", { name: "More" }));
    fireEvent.click(
      within(screen.getByRole("menu", { name: "More" })).getByRole("menuitem", {
        name: "Customize navigation…",
      }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Customize left navigation",
    });

    const messagesGroup = within(dialog).getByRole("group", {
      name: "Position for Messages",
    });
    expect(
      within(messagesGroup).getByRole("button", { name: "More" }),
    ).toBeDisabled();

    const studioGroup = within(dialog).getByRole("group", {
      name: "Position for Live Studio",
    });
    fireEvent.click(within(studioGroup).getByRole("button", { name: "Main" }));

    const actionCenterGroup = within(dialog).getByRole("group", {
      name: "Position for Action Center",
    });
    fireEvent.click(
      within(actionCenterGroup).getByRole("button", { name: "More" }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));

    expect(
      within(primary).getByRole("link", { name: "Live Studio" }),
    ).not.toHaveAttribute("data-temporary-active");
    // Urgent unread mention badge bubbles up onto More while Action Center is hidden.
    expect(within(primary).getByTestId("more-urgent-badge")).toHaveTextContent(
      "1",
    );

    // Reopen customizer and reset to defaults.
    fireEvent.click(within(primary).getByRole("button", { name: /^More/ }));
    fireEvent.click(
      within(screen.getByRole("menu", { name: /^More/ })).getByRole(
        "menuitem",
        { name: "Customize navigation…" },
      ),
    );
    const resetDialog = await screen.findByRole("dialog", {
      name: "Customize left navigation",
    });
    fireEvent.click(
      within(resetDialog).getByRole("button", { name: "Reset to default" }),
    );
    fireEvent.click(within(resetDialog).getByRole("button", { name: "Done" }));

    expect(
      within(primary)
        .getAllByRole("link")
        .map((link) => link.getAttribute("aria-label")),
    ).toEqual([
      "Messages",
      "Library",
      "Pulse",
      "Wiki",
      "Dashboard",
      "Connectors",
      "Live Studio",
    ]);
    window.localStorage.clear();
  });

  it("binds the unified sidebar toggle on Settings routes to the settings sidebar state", async () => {
    const desktop = window as { lingerDesktop?: unknown };
    desktop.lingerDesktop = {};
    try {
      window.localStorage.clear();
      const fixture = await navigationFixture();
      renderNavigation(
        fixture,
        new QueryClient(),
        `/t/${fixture.tenant.id}/settings/general`,
      );
      const toggle = screen.getByRole("button", {
        name: "Hide Settings navigation",
      });
      expect(toggle).toHaveAttribute("data-sidebar-module", "settings");
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      fireEvent.click(toggle);
      expect(
        screen.getByRole("button", { name: "Show Settings navigation" }),
      ).toHaveAttribute("aria-expanded", "false");
    } finally {
      delete desktop.lingerDesktop;
      window.localStorage.clear();
    }
  });

  it("hides the sidebar WorkingNowStrip needs-you banner while viewing the Room that owns the only pending item", async () => {
    const fixture = await navigationFixture();
    const targetRoom = fixture.rooms[0]!;
    const otherRoom = fixture.rooms[1]!;
    const roomsWithoutMentions = fixture.rooms.map((room) => ({
      ...room,
      unread_mention_count: 0,
    }));
    fixture.runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/inbox/needs-you",
      () => ({
        counts: {
          decisions: 1,
          herdr_terminals: 0,
          needs_you: 1,
          snoozed: 0,
          waiting: 0,
        },
        decisions: [
          {
            card_id: "card-in-active-room",
            created_at: "2026-12-10T00:00:00Z",
            message_id: "msg-1",
            room_id: targetRoom.id,
            room_name: targetRoom.name,
            snoozed: false,
            summary: "Connect an account",
          },
        ],
        herdr_terminals: [],
        waiting_work_items: [],
      }),
    );

    const activeFixture = { ...fixture, rooms: roomsWithoutMentions };
    const { unmount } = render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={activeFixture.runtime}>
          <MemoryRouter
            initialEntries={[
              `/t/${activeFixture.tenant.id}/rooms/${targetRoom.id}/chat`,
            ]}
          >
            <Routes>
              <Route
                element={
                  <RoomNavigation
                    accountId="account-owner"
                    mobileOpen={false}
                    onCloseMobile={() => {}}
                    onCreateRoom={() => {}}
                    rooms={activeFixture.rooms}
                    tenant={activeFixture.tenant}
                    username="owner"
                  />
                }
                path="/t/:tenantId/rooms/:roomId/:view"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByRole("navigation", { name: "Room navigation" });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Action Center (1)" }),
      ).toBeVisible();
    });
    expect(screen.queryByTestId("live-pulse-trigger")).toBeNull();
    unmount();

    render(
      <QueryClientProvider client={new QueryClient()}>
        <TeamHubRuntimeProvider runtime={activeFixture.runtime}>
          <MemoryRouter
            initialEntries={[
              `/t/${activeFixture.tenant.id}/rooms/${otherRoom.id}/chat`,
            ]}
          >
            <Routes>
              <Route
                element={
                  <RoomNavigation
                    accountId="account-owner"
                    mobileOpen={false}
                    onCloseMobile={() => {}}
                    onCreateRoom={() => {}}
                    rooms={activeFixture.rooms}
                    tenant={activeFixture.tenant}
                    username="owner"
                  />
                }
                path="/t/:tenantId/rooms/:roomId/:view"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("live-pulse-trigger")).toHaveTextContent(
      "1 item needs you",
    );
  });
});

async function navigationFixture() {
  const runtime = createTestTeamHubRuntime();

  const tenant = runtime.seed.tenant;
  const rooms = await teamHubData(
    runtime.client.api.GET("/v0/tenants/{tenantId}/rooms", {
      params: { path: { tenantId: tenant.id } },
    }),
  );
  const otherTenant = {
    ...tenant,
    id: "tenant-southstar",
    name: "Southstar",
  };

  return {
    otherTenant,
    rooms: rooms.items,
    runtime,
    tenant,
  };
}

function renderNavigation(
  fixture: Awaited<ReturnType<typeof navigationFixture>>,
  queryClient: QueryClient,
  initialEntry = `/t/${fixture.tenant.id}/rooms/${fixture.rooms[0]!.id}/chat`,
  anotherMeRoomId?: string,
  onOpenSearch?: () => void,
  onCloseMobile: () => void = vi.fn(),
  webTopBarHost?: HTMLElement | null,
) {
  const navigation = (
    <>
      <RoomNavigation
        onOpenSearch={onOpenSearch}
        username="jenny"
        accountMenu={<button aria-label="Account menu test slot" />}
        anotherMeRoomId={anotherMeRoomId}
        mobileOpen
        onCloseMobile={onCloseMobile}
        onCreateRoom={vi.fn()}
        rooms={fixture.rooms}
        tenant={fixture.tenant}
        webTopBarHost={webTopBarHost}
      />
      <LocationProbe />
    </>
  );

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={fixture.runtime}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route
              element={navigation}
              path="/t/:tenantId/rooms/:roomId/:view"
            />
            <Route element={navigation} path="/t/:tenantId/library/*" />
            <Route
              element={navigation}
              path="/t/:tenantId/documents/:documentId"
            />
            <Route element={navigation} path="/t/:tenantId/wiki-preview" />
            <Route element={navigation} path="/t/:tenantId/dashboard/*" />
            <Route element={navigation} path="/t/:tenantId/work-items/*" />
            <Route element={navigation} path="/t/:tenantId/briefing" />
            <Route element={navigation} path="/t/:tenantId/studio" />
            <Route element={navigation} path="/t/:tenantId/moments" />
            <Route element={navigation} path="/t/:tenantId/ideas" />
            <Route element={navigation} path="/t/:tenantId/goals" />
            <Route element={navigation} path="/t/:tenantId/apps" />
            <Route element={navigation} path="/t/:tenantId/computers" />
            <Route element={navigation} path="/t/:tenantId/settings/*" />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function LocationProbe() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}
