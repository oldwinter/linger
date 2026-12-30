import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import {
  createMemoryRouter,
  Link,
  RouterProvider,
  useOutletContext,
  useLocation,
} from "react-router";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from "vitest";

import { markDesktopShell } from "@/app/desktop-shell";
import type { RoomShellOutletContext } from "@/features/search/room-search-scope";
import { SettingsLayout } from "@/features/settings/settings-page";
import { createMediaQueryList } from "@/test/global-properties";
import {
  acceptRoomCreation,
  acceptRoomMembers,
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteHandler,
} from "@/test/teamhub-test-server";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  type TeamHubRuntime,
  TeamHubRuntimeProvider,
} from "@/features/teamhub/teamhub-runtime";

import {
  clearArrivalNotificationPositions,
  writeArrivalNotificationPosition,
} from "./arrival-notification-position";
import {
  teamHubIdentityQueryKey,
  teamHubIdentityQueryOptions,
  teamHubTenantQueryOptions,
  tenantRoomsQueryKey,
} from "./room-queries";
import { browserRoomMessageOutbox } from "./chat/room-message-outbox";
import { useInterfaceMode } from "./interface-mode/workspace-context";
import { RoomShell } from "./room-shell";
import { RoomSurface } from "./room-surface";
import {
  closePocketNote,
  openPocketNote,
  readPocketNoteHold,
  registerPocketNoteClose,
} from "./pocket-notes/pocket-note-hold";
import { VoiceTargetProbe, SuspendingRoomContent } from "./room-shell.fixtures";
import {
  voiceNavigate,
  voiceSearch,
  voiceSearchResults,
} from "./chat/voice-mode/voice-ui-bridge";

import {
  setMentionNotificationOpenObserverForTest,
  type MentionNotificationObservedProps,
} from "./room-mention-notifications";

const mentionNotification = {
  lastProps: undefined as MentionNotificationObservedProps | undefined,
  open: undefined as ((roomId: string, messageId?: string) => void) | undefined,
};

beforeEach(() => {
  setMentionNotificationOpenObserverForTest((open, props) => {
    mentionNotification.open = open;
    mentionNotification.lastProps = props;
  });
});

afterEach(() => {
  mentionNotification.open = undefined;
  mentionNotification.lastProps = undefined;
  vi.restoreAllMocks();
});

describe("Room shell Account menu", () => {
  it.each(["listRooms", "getAnotherMe"] as const)(
    "keeps Room content usable while %s loads",
    async (method) => {
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { anotherMe, listRooms, runtime } = await renderAccountShell({
        initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
        ...(method === "getAnotherMe" ? { anotherMeReady: pending } : {}),
        configureRuntime: (runtime, listRooms) => {
          vi.spyOn(runtime.events, "subscribeSignals");
          if (method === "listRooms") {
            const original = listRooms.getMockImplementation()!;
            listRooms.mockImplementation(async (request) => {
              await pending;
              return original(request);
            });
          }
        },
      });
      const content = screen.getByText("Shell content");
      expect(content).toBeVisible();
      // The event stream starts while the sidebar request is still pending;
      // the shell and the voice backend each listen to it.
      await waitFor(() =>
        expect(runtime.events.subscribeSignals).toHaveBeenCalledTimes(2),
      );
      // The list and the Another Me card land together: nothing of the list
      // shows while either is still loading.
      expect(screen.queryByRole("link", { name: "all" })).toBeNull();
      await act(async () => release());
      expect(await screen.findByRole("link", { name: "all" })).toBeVisible();
      expect(screen.getByText("Shell content")).toBe(content);
      expect(method === "listRooms" ? listRooms : anotherMe).toHaveBeenCalled();
      expect(runtime.events.subscribeSignals).toHaveBeenCalledTimes(2);
    },
  );

  it("recovers a failed sidebar list without replacing the current Room", async () => {
    await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
      configureRuntime: (_runtime, listRooms) => {
        listRooms.mockImplementationOnce(() => {
          throw new Error("Temporary list failure");
        });
      },
    });
    const content = screen.getByText("Shell content");
    expect(
      await screen.findByRole("button", { name: "Retry Rooms" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry Rooms" }));
    expect(await screen.findByRole("link", { name: "all" })).toBeVisible();
    expect(screen.getByText("Shell content")).toBe(content);
    expect(
      screen.queryByRole("button", { name: "Retry Rooms" }),
    ).not.toBeInTheDocument();
  });

  it("creates a Room from the navigation and opens its add-members step over the shell", async () => {
    const { router, runtime } = await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
      configureRuntime: (runtime) => {
        acceptRoomCreation(runtime);
        acceptRoomMembers(runtime);
      },
    });
    fireEvent.click(await shellControl("Open Room navigation"));
    // The shared create menu lives in the lazily loaded navigation.
    fireEvent.click(await shellControl("Create chat"));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Create Room" }),
    );
    const dialog = await screen.findByRole(
      "dialog",
      { name: "Add Room members" },
      { timeout: 10_000 },
    );
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/rooms/room-created-1/chat",
    );
    expect(
      runtime.server.requestsTo("POST", "/v0/tenants/{tenantId}/rooms"),
    ).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Skip for now" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Add Room members" }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Shell content")).toBeVisible();
  });

  it("opens global search from the shortcut and the rail, even inside a rich-text editor", async () => {
    await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    document.body.append(editor);
    // The shortcut wins over editor key bindings: it is handled in the capture
    // phase before the editor sees the keystroke.
    const editorSaw = vi.fn();
    editor.addEventListener("keydown", editorSaw);
    await act(async () => {
      await import("@/features/search/global-search-dialog");
      fireEvent.keyDown(editor, { key: "k", metaKey: true });
    });
    const editorDialog = await screen.findByRole("dialog", { name: "Search" });
    expect(editorSaw).not.toHaveBeenCalled();
    fireEvent.keyDown(
      within(editorDialog).getByRole("combobox", {
        name: "Search messages, docs, people, agents and rooms",
      }),
      { key: "Escape" },
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Search" }),
      ).not.toBeInTheDocument(),
    );
    editor.remove();
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Search" });
    const input = within(dialog).getByRole("combobox", {
      name: "Search messages, docs, people, agents and rooms",
    });
    expect(input).toBeVisible();
    // The shortcut stays Tenant-wide: no Room or Thread chip narrows it.
    expect(
      within(dialog).queryByRole("button", { name: /Remove .* scope/ }),
    ).toBeNull();
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Search" }),
      ).not.toBeInTheDocument(),
    );
    const topBarSearch = await screen.findByTestId(
      "topbar-search-button",
      undefined,
      { timeout: 10_000 },
    );
    fireEvent.click(topBarSearch);
    expect(await screen.findByRole("dialog", { name: "Search" })).toBeVisible();
    expect(screen.getByText("Shell content")).toBeVisible();
  });

  it("opens global search from the persistent top-bar button on non-Room routes", async () => {
    await renderAccountShell({ initialEntry: "/t/tenant-northstar/apps" });
    await act(async () => {
      await import("@/features/search/global-search-dialog");
    });

    fireEvent.click(await shellControl("Search"));
    expect(await screen.findByRole("dialog", { name: "Search" })).toBeVisible();
  });

  it("leaves Cmd/Ctrl+F to the browser outside a Room", async () => {
    await renderAccountShell({ initialEntry: "/t/tenant-northstar/apps" });
    await act(async () => {
      await import("@/features/search/global-search-dialog");
    });

    // No Room is open, so nothing takes the key and the find bar stays the
    // browser's.
    expect(fireEvent.keyDown(window, { key: "f", ctrlKey: true })).toBe(true);
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
  });

  it("toggles global search closed on Cmd/Ctrl+K and ignores Cmd/Ctrl+K and Cmd/Ctrl+J when another modal is open", async () => {
    const { router } = await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });
    await act(async () => {
      await import("@/features/search/global-search-dialog");
    });

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(await screen.findByRole("dialog", { name: "Search" })).toBeVisible();

    // Cmd+J is ignored while Search is open.
    fireEvent.keyDown(window, { key: "j", metaKey: true });
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/rooms/room-all/chat",
    );

    // Cmd+K toggles Search closed when it is the active dialog.
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Search" }),
      ).not.toBeInTheDocument(),
    );

    // Another modal dialog blocks both Cmd+K and Cmd+J.
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.append(modal);
    try {
      fireEvent.keyDown(window, { key: "k", metaKey: true });
      fireEvent.keyDown(window, { key: "j", metaKey: true });
      expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-all/chat",
      );
    } finally {
      modal.remove();
    }
  });

  it("disables Cmd/Ctrl+K and Cmd/Ctrl+J while the LocalComputerGate is active", async () => {
    const { router } = await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
      configureRuntime: (runtime) => {
        runtime.server.on(
          "GET",
          "/v0/tenants/{tenantId}/another-me",
          () => ({}),
        );
      },
    });
    await act(async () => {
      await import("@/features/search/global-search-dialog");
    });
    // Wait for the shell to mark itself inert under the setup gate.
    await waitFor(() =>
      expect(document.querySelector(".app-shell")?.hasAttribute("inert")).toBe(
        true,
      ),
    );

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.keyDown(window, { key: "j", metaKey: true });
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/rooms/room-all/chat",
    );
  });

  it("leaves the tower shortcut to Engineering Mode Labs, Action Center, dialogs and editors when appropriate", async () => {
    const { router, identity } = await renderAccountShell({
      configureRuntime: (runtime) => {
        localStorage.setItem(
          `linger.interface.v1:${encodeURIComponent(runtime.seed.identity.account.id)}`,
          JSON.stringify({ mode: "expert" }),
        );
      },
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });
    const shortcut = () =>
      fireEvent.keyDown(window, { key: "O", metaKey: true, shiftKey: true });
    const key = "linger.labs.v1:" + identity.account.id;
    const modeStorageKey = `linger.interface.v1:${encodeURIComponent(identity.account.id)}`;
    const previous = localStorage.getItem(key);
    const layer = document.createElement("div");
    document.body.append(layer);
    try {
      localStorage.removeItem(key);
      expect(shortcut()).toBe(true);
      localStorage.setItem(
        key,
        JSON.stringify({ enabled: { "live-studio": true } }),
      );
      layer.dataset.activityPopoverOpen = "true";
      expect(shortcut()).toBe(true);
      delete layer.dataset.activityPopoverOpen;
      layer.setAttribute("role", "dialog");
      layer.setAttribute("aria-modal", "true");
      expect(shortcut()).toBe(true);
      layer.removeAttribute("role");
      layer.setAttribute("contenteditable", "");
      layer.tabIndex = 0;
      layer.focus();
      expect(shortcut()).toBe(true);
      layer.blur();
      expect(router.state.location.pathname).toContain("room-all/chat");
      expect(shortcut()).toBe(false);
      await waitFor(() => expect(router.state.location.hash).toBe("#tower"));
      expect(router.state.location.pathname).toBe("/t/tenant-northstar/studio");
      fireEvent.keyDown(window, { key: "o", ctrlKey: true, shiftKey: true });
      await waitFor(() => expect(router.state.location.hash).toBe(""));
      await act(async () => {
        await router.navigate(
          "/t/tenant-northstar/studio#tower?actor=b&room=rb",
        );
      });
      expect(router.state.location.hash).toBe("#tower?actor=b&room=rb");
      fireEvent.keyDown(window, { key: "o", ctrlKey: true, shiftKey: true });
      await waitFor(() => expect(router.state.location.hash).toBe(""));
      expect(router.state.location.pathname).toBe("/t/tenant-northstar/studio");

      // P3-R6-01: Preserve location.search (?filter=today) across all 4 Studio Ctrl/Cmd+Shift+O toggles.
      await act(async () => {
        await router.navigate("/t/tenant-northstar/studio?filter=today#tower");
      });
      await act(async () => {
        fireEvent.keyDown(window, { key: "o", ctrlKey: true, shiftKey: true });
      });
      await waitFor(() => expect(router.state.location.hash).toBe(""));
      expect(router.state.location.search).toBe("?filter=today");

      await act(async () => {
        fireEvent.keyDown(window, { key: "o", ctrlKey: true, shiftKey: true });
      });
      await waitFor(() => expect(router.state.location.hash).toBe("#tower"));
      expect(router.state.location.search).toBe("?filter=today");

      await act(async () => {
        await router.navigate(
          "/t/tenant-northstar/studio?filter=today#tower?actor=b&room=rb",
        );
      });
      await act(async () => {
        fireEvent.keyDown(window, { key: "o", ctrlKey: true, shiftKey: true });
      });
      await waitFor(() => expect(router.state.location.hash).toBe(""));
      expect(router.state.location.search).toBe("?filter=today");

      await act(async () => {
        await router.navigate("/t/tenant-northstar/studio?filter=today#canvas");
      });
      await act(async () => {
        fireEvent.keyDown(window, { key: "o", ctrlKey: true, shiftKey: true });
      });
      await waitFor(() => expect(router.state.location.hash).toBe("#tower"));
      expect(router.state.location.search).toBe("?filter=today");
    } finally {
      layer.remove();
      localStorage.removeItem(modeStorageKey);
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
  });

  it("lets Settings › Shortcuts rehearse Cmd+K and Cmd+J without opening search or jumping", async () => {
    const { router } = await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });
    await act(async () => {
      await import("@/features/search/global-search-dialog");
      await router.navigate("/t/tenant-northstar/settings/shortcuts");
    });

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.keyDown(window, { key: "j", metaKey: true });
    fireEvent.keyDown(window, { key: ",", metaKey: true });
    fireEvent.keyDown(window, { ctrlKey: true, key: "," });
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/settings/shortcuts",
    );
  });

  it("ignores Cmd/Ctrl+J while typing inside a textarea or contenteditable editor", async () => {
    const { router } = await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });

    const textarea = document.createElement("textarea");
    const richEditor = document.createElement("div");
    richEditor.setAttribute("contenteditable", "true");
    document.body.append(textarea, richEditor);
    try {
      textarea.focus();
      fireEvent.keyDown(textarea, { key: "j", metaKey: true });
      fireEvent.keyDown(textarea, { key: "j", ctrlKey: true });
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-all/chat",
      );

      richEditor.focus();
      fireEvent.keyDown(richEditor, { key: "j", metaKey: true });
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-all/chat",
      );

      richEditor.blur();
      fireEvent.keyDown(window, { key: "j", metaKey: true });
      expect(
        await screen.findByRole("dialog", { name: "Search" }),
      ).toBeVisible();
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-all/chat",
      );
    } finally {
      textarea.remove();
      richEditor.remove();
    }
  });

  it("toggles Action Center with Cmd/Ctrl+. outside editable fields", async () => {
    await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });

    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    try {
      textarea.focus();
      fireEvent.keyDown(textarea, { key: ".", metaKey: true });
      expect(screen.queryByTestId("live-center-panel")).toBeNull();

      textarea.blur();
      fireEvent.keyDown(window, { key: ".", metaKey: true });
      expect(await screen.findByTestId("live-center-panel")).toBeVisible();

      fireEvent.keyDown(window, { key: ".", metaKey: true });
      await waitFor(() =>
        expect(screen.queryByTestId("live-center-panel")).toBeNull(),
      );
    } finally {
      textarea.remove();
    }
  });

  it("navigates to Settings when Desktop app menu sends window.onNavigate('/settings')", async () => {
    let navListener: ((path: string) => void) | undefined;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      window: {
        onNavigate: (cb: (path: string) => void) => {
          navListener = cb;
          return () => {
            navListener = undefined;
          };
        },
      },
    };
    try {
      const { router } = await renderAccountShell({
        initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
      });
      act(() => navListener?.("/settings"));
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(
          "/t/tenant-northstar/settings/general",
        ),
      );
      act(() => navListener?.("/settings/about"));
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(
          "/t/tenant-northstar/settings/about",
        ),
      );
    } finally {
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });

  it("navigates to a promoted Side Chat room and refreshes side-chat queries when Desktop sends window.onNavigate('/t/:tenantId/rooms/...')", async () => {
    let navListener: ((path: string) => void) | undefined;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      window: {
        onNavigate: (cb: (path: string) => void) => {
          navListener = cb;
          return () => {
            navListener = undefined;
          };
        },
      },
    };
    try {
      const { queryClient, router } = await renderAccountShell({
        initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
      });
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
      queryClient.setQueryData(
        [
          "teamhub",
          "tenant-northstar",
          "room",
          "room-another-me",
          "side-chats",
        ],
        [],
      );

      act(() =>
        navListener?.("/t/tenant-northstar/rooms/room-side-chat-1/chat"),
      );
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(
          "/t/tenant-northstar/rooms/room-side-chat-1/chat",
        ),
      );
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ["teamhub", "tenant-northstar", "side-chats"],
      });
      expect(
        queryClient.getQueryState([
          "teamhub",
          "tenant-northstar",
          "room",
          "room-another-me",
          "side-chats",
        ])?.isInvalidated,
      ).toBe(true);

      invalidateSpy.mockClear();
      act(() => navListener?.("/t/other-tenant/rooms/room-foreign/chat"));
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-side-chat-1/chat",
      );
      expect(invalidateSpy).not.toHaveBeenCalled();
    } finally {
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });

  it("returns to the Rooms workbench with Live Center active when Desktop sends window.onNavigate('/__action-center') from another route", async () => {
    let navListener: ((path: string) => void) | undefined;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      window: {
        onNavigate: (cb: (path: string) => void) => {
          navListener = cb;
          return () => {
            navListener = undefined;
          };
        },
      },
    };
    try {
      const { router } = await renderAccountShell({
        initialEntry: "/t/tenant-northstar/settings/account",
      });
      await act(async () => {
        await import("@/features/search/global-search-dialog");
      });
      fireEvent.keyDown(window, { key: "k", metaKey: true });
      expect(
        await screen.findByRole("dialog", { name: "Search" }),
      ).toBeVisible();

      act(() => navListener?.("/__action-center"));
      expect(await screen.findByTestId("live-center-panel")).toBeVisible();
      expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
      expect(router.state.location.pathname).toContain("/rooms/");

      // Desktop tray running shortcut passes ?tab=running and lands directly on the Live tab.
      act(() => navListener?.("/__action-center?tab=running"));
      const activePanel = await screen.findByTestId("live-center-panel");
      expect(
        within(activePanel).getByRole("tab", { name: /Live/ }),
      ).toHaveAttribute("aria-selected", "true");
    } finally {
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });

  it("opens and switches Action Center tabs via the linger:open-action-center window custom event", async () => {
    await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });

    expect(screen.queryByTestId("live-center-panel")).toBeNull();

    act(() => {
      window.dispatchEvent(
        new CustomEvent("linger:open-action-center", {
          detail: { tab: "running" },
        }),
      );
    });
    const panel = await screen.findByTestId("live-center-panel");
    expect(within(panel).getByRole("tab", { name: /Live/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    act(() => {
      window.dispatchEvent(
        new CustomEvent("linger:open-action-center", {
          detail: { tab: "needs-you" },
        }),
      );
    });
    expect(
      within(panel).getByRole("tab", { name: /Needs you/ }),
    ).toHaveAttribute("aria-selected", "true");
  });

  it("buffers a cold-start Desktop window.onNavigate('/__action-center') event until RoomShell mounts", async () => {
    let navListener: ((path: string) => void) | undefined;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      window: {
        onNavigate: (cb: (path: string) => void) => {
          navListener = cb;
          return () => {
            navListener = undefined;
          };
        },
      },
    };
    const root = document.createElement("html");
    try {
      markDesktopShell(root);
      expect(navListener).toBeDefined();
      navListener?.("/__action-center");

      const { router } = await renderAccountShell({
        initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
      });
      expect(await screen.findByTestId("live-center-panel")).toBeVisible();
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-all/chat",
      );
    } finally {
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });

  it("ignores Desktop Action Center navigation while LocalComputerGate is blocking", async () => {
    let navListener: ((path: string) => void) | undefined;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      window: {
        onNavigate: (cb: (path: string) => void) => {
          navListener = cb;
          return () => {
            navListener = undefined;
          };
        },
      },
    };
    try {
      await renderAccountShell({
        initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
        configureRuntime: (runtime) => {
          runtime.server.on(
            "GET",
            "/v0/tenants/{tenantId}/another-me",
            () => ({}),
          );
        },
      });
      await waitFor(() =>
        expect(
          document.querySelector(".app-shell")?.hasAttribute("inert"),
        ).toBe(true),
      );
      act(() => navListener?.("/__action-center"));
      expect(screen.queryByTestId("action-center-drawer")).toBeNull();
    } finally {
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });

  it("opens global search from a shortcut pressed as the shell first appears", async () => {
    await act(async () => {
      await import("@/features/search/global-search-dialog");
    });
    // Press the shortcut from the mutation that paints the shell, before any
    // passive effect could run, so a late-armed listener drops the keystroke.
    let pressed = false;
    const observer = new MutationObserver(() => {
      if (pressed) return;
      if (!screen.queryByRole("button", { name: "Open Room navigation" })) {
        return;
      }
      pressed = true;
      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      await renderAccountShell({
        initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
      });
    } finally {
      observer.disconnect();
    }
    expect(pressed).toBe(true);
    expect(await screen.findByRole("dialog", { name: "Search" })).toBeVisible();
  });

  it("lets Live voice switch pages and open a search already filled in", async () => {
    await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });
    await act(async () => {
      await import("@/features/search/global-search-dialog");
    });
    let navigated = false;
    act(() => {
      navigated = voiceNavigate("/t/tenant-northstar/apps");
    });
    expect(navigated).toBe(true);
    act(() => {
      expect(voiceSearch("Launch plan")).toBe(true);
    });
    const dialog = await screen.findByRole("dialog", { name: "Search" });
    const input = within(dialog).getByRole("combobox", {
      name: "Search messages, docs, people, agents and rooms",
    });
    expect(input).toHaveValue("Launch plan");
    // The open dialog offers its results to voice, then stops when closed.
    expect(Array.isArray(voiceSearchResults())).toBe(true);
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Search" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("closes an open Pocket Note when Live voice opens search", async () => {
    await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });
    await act(async () => {
      await import("@/features/search/global-search-dialog");
    });

    const closeSpy = vi.fn(() => closePocketNote());
    openPocketNote({ tenantId: "tenant-northstar" });
    registerPocketNoteClose(closeSpy);
    try {
      expect(readPocketNoteHold()).toEqual({ tenantId: "tenant-northstar" });
      act(() => {
        expect(voiceSearch("Q3 budget")).toBe(true);
      });

      expect(closeSpy).toHaveBeenCalledOnce();
      expect(readPocketNoteHold()).toBeUndefined();

      const dialog = await screen.findByRole("dialog", { name: "Search" });
      const input = within(dialog).getByRole("combobox", {
        name: "Search messages, docs, people, agents and rooms",
      });
      expect(input).toHaveValue("Q3 budget");
    } finally {
      registerPocketNoteClose(undefined);
      closePocketNote();
    }
  });

  it("opens the Account menu from the mobile rail and opens the Settings page", async () => {
    mockMobileViewport();
    const { router, identity } = await renderAccountShell();
    fireEvent.click(await shellControl("Open Room navigation"));
    const trigger = screen.getByRole("button", { name: "Account menu" });
    expect(trigger).toHaveClass("h-11", "w-full");
    expect(
      within(trigger).getByTestId("account-menu-display-name"),
    ).toHaveTextContent("Jenny Bin");
    expect(
      screen.queryByRole("link", { name: "Settings" }),
    ).not.toBeInTheDocument();
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "Account menu" });
    expect(within(menu).getByText("Jenny Bin")).toBeVisible();
    expect(within(menu).getByText(identity.account.email)).toBeVisible();
    const settings = within(menu).getByRole("menuitem", { name: "Settings" });
    await waitFor(() => expect(settings).toHaveFocus());
    expect(
      within(menu).getByRole("menuitem", { name: "Switch to Engineering" }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", {
        name: /Getting started checklist/,
      }),
    ).toBeVisible();
    expect(
      within(menu).queryByRole("menuitem", { name: "Onboarding Guide" }),
    ).toBeNull();
    const logout = within(menu).getByRole("menuitem", { name: "Log out" });
    // Step down through the menu (including relocated global items) to Log out.
    const menuItems = within(menu).getAllByRole("menuitem");
    for (
      let i = 0;
      i < menuItems.length + 2 && document.activeElement !== logout;
      i++
    ) {
      fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    }
    expect(logout).toHaveFocus();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "Settings" }));
    // Settings is a page of the Space shell.
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/settings/general",
      ),
    );
    expect(screen.getByText("Shell content")).toBeVisible();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Close Room navigation" }),
    ).not.toBeInTheDocument();
  }, 20_000);

  it("keeps logout failure visible after the menu and mobile rail close, then retries without duplicates", async () => {
    mockMobileViewport();
    const { runtime, router } = await renderAccountShell();
    vi.spyOn(browserRoomMessageOutbox, "clearAccount").mockResolvedValue();
    let failLogout!: (error: Error) => void;
    const logout = vi
      .fn<TestRouteHandler>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            failLogout = reject;
          }),
      )
      .mockReturnValue(undefined);
    runtime.server.on("POST", "/v0/auth/logout", logout);
    fireEvent.click(await shellControl("Open Room navigation"));
    fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Log out" }));
    await waitFor(() => expect(logout).toHaveBeenCalledOnce());
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Close Room navigation" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Open Room navigation" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
    const pending = screen.getByRole("menuitem", { name: "Logging out..." });
    expect(pending).toBeDisabled();
    fireEvent.click(pending);
    expect(logout).toHaveBeenCalledOnce();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    fireEvent.click(
      screen.getByRole("button", { name: "Close Room navigation" }),
    );
    await act(async () => failLogout(new Error("Response lost")));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not confirm logout. Please retry.",
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent("still active");
    expect(screen.getByText("Shell content")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry logout" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(logout).toHaveBeenCalledTimes(2);
  });
});

function mockMobileViewport() {
  vi.spyOn(window, "matchMedia").mockImplementation((query) =>
    createMediaQueryList(query, query === "(width < 48rem)"),
  );
}

describe("Room shell mention notifications", () => {
  it("shows Another Me arrivals in the top-right card by default, switches immediately to the bottom row, and preserves open and dismiss", async () => {
    clearArrivalNotificationPositions();
    const { queryClient, router, runtime } = await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });
    await screen.findByRole("link", { name: "all" });
    const page = screen.getByText("Shell content").closest(".app-page-card");
    const notice = { name: "Another Me arrived" };
    expect(screen.queryByRole("complementary", notice)).toBeNull();
    const pushArrival = (id: string, rawMessage: string) => {
      const items = runtime.seed.rooms.map((room) =>
        room.id === "room-another-me"
          ? {
              ...room,
              latest_message: {
                ...room.latest_message!,
                id,
                raw_message: rawMessage,
              },
            }
          : room,
      );
      act(() => {
        queryClient.setQueryData(tenantRoomsQueryKey(runtime.seed.tenant.id), {
          items,
        });
      });
    };

    const liveRegion = screen.getByTestId("another-me-arrived-live-region");
    expect(liveRegion).not.toHaveAttribute("role", "status");
    expect(liveRegion).toHaveAttribute("aria-live", "polite");
    expect(liveRegion).toHaveAttribute("aria-atomic", "true");
    expect(liveRegion).toHaveTextContent("");
    expect(within(liveRegion).queryAllByRole("button")).toEqual([]);
    expect(screen.queryByRole("status")).toBeNull();

    pushArrival("new-arrival-1", "The notes are ready.");
    const banner = await screen.findByRole("complementary", notice);
    expect(liveRegion).toHaveTextContent(
      "Jenny's Delegate: The notes are ready.",
    );
    expect(within(liveRegion).queryAllByRole("button")).toEqual([]);
    expect(banner.parentElement).toHaveClass(
      "app-work-surface",
      "relative",
      "flex-col",
    );
    expect(banner).toHaveAttribute("data-notification-position", "top-right");
    expect(
      within(banner).getAllByTestId("another-me-arrived-card"),
    ).toHaveLength(1);

    // Consecutive arrival stacks without replacing or overlapping the first.
    pushArrival("new-arrival-2", "Second follow-up ready.");
    await waitFor(() =>
      expect(
        within(banner).getAllByTestId("another-me-arrived-card"),
      ).toHaveLength(2),
    );

    // Switching preference to bottom takes effect immediately in the live shell.
    act(() => {
      writeArrivalNotificationPosition(
        runtime.seed.identity.account.id,
        "bottom",
      );
    });
    expect(banner).toHaveAttribute("data-notification-position", "bottom");
    expect(banner.previousElementSibling).toBe(page);

    // Switching back to top-right restores the floating cards immediately.
    act(() => {
      writeArrivalNotificationPosition(
        runtime.seed.identity.account.id,
        "top-right",
      );
    });
    expect(banner).toHaveAttribute("data-notification-position", "top-right");

    // Dismissing the top card keeps the earlier card visible.
    fireEvent.click(
      within(banner).getAllByRole("button", { name: "Dismiss" })[0]!,
    );
    expect(
      within(banner).getAllByTestId("another-me-arrived-card"),
    ).toHaveLength(1);

    // Clicking Open navigates to Another Me's room on that exact message.
    fireEvent.click(within(banner).getByRole("button", { name: "Open" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-another-me/chat",
      ),
    );
    expect(router.state.location.search).toBe("?message=new-arrival-1");
    await waitFor(() =>
      expect(screen.queryByRole("complementary", notice)).toBeNull(),
    );
    expect(page).toBeVisible();
  });

  it("opens the announced Message in the Room that is already showing", async () => {
    const { router } = await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });

    await act(async () => mentionNotification.open?.("room-all", "message-9"));

    await waitFor(() =>
      expect(router.state.location.search).toBe("?message=message-9"),
    );
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/rooms/room-all/chat",
    );
  });

  it("opens only the Room for a Room-level notice", async () => {
    const { router } = await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });

    await act(async () => mentionNotification.open?.("room-other"));

    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-other/chat",
      ),
    );
    expect(router.state.location.search).toBe("");
  });
});

describe("Room shell document title", () => {
  it("names the tab after the active section or Room, the Space owner, and unread activity", async () => {
    document.title = "Linger";
    const { router } = await renderAccountShell();

    await waitFor(() =>
      expect(document.title).toBe("(2) Connectors · Jenny Bin's space"),
    );

    await act(async () => {
      await router.navigate("/t/tenant-northstar/rooms/room-all/chat");
    });
    await waitFor(() =>
      expect(document.title).toBe("(2) all · Jenny Bin's space"),
    );

    await act(async () => {
      await router.navigate("/t/tenant-northstar/library/wiki");
    });
    await waitFor(() =>
      expect(document.title).toBe("(2) Wiki · Jenny Bin's space"),
    );

    await act(async () => {
      await router.navigate("/t/tenant-northstar/settings/general");
    });
    await waitFor(() =>
      expect(document.title).toBe("(2) Settings · Jenny Bin's space"),
    );

    await act(async () => {
      await router.navigate("/t/tenant-northstar/briefing");
    });
    await waitFor(() =>
      expect(document.title).toBe("(2) Bot FM & Briefing · Jenny Bin's space"),
    );
  });
});

/** The shell suspends on its Tenant bootstrap, which outlasts the default wait. */
function shellControl(name: string) {
  return screen.findByRole("button", { name }, { timeout: 10_000 });
}

it("keeps the interface value across unrelated navigation state and refreshes it on a mode change", async () => {
  const observe = vi.fn();
  function Probe() {
    observe(useLocation().key, useInterfaceMode());
    return null;
  }
  const { router } = await renderAccountShell({
    content: <Probe />,
    initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
  });
  await screen.findByRole("link", { name: "all" });
  const before = observe.mock.lastCall!;
  const mode = before[1];
  await act(async () => {
    await router.navigate(router.state.location.pathname, {
      state: { refresh: true },
    });
  });
  expect(observe.mock.lastCall![0]).not.toBe(before[0]);
  expect(observe.mock.lastCall![1]).toBe(mode);
  act(() => {
    mode.choose(mode.simple ? "expert" : "simple");
  });
  expect(observe.mock.lastCall![1].simple).toBe(!mode.simple);
});

async function renderAccountShell({
  content = <p>Shell content</p>,
  anotherMeReady = Promise.resolve(),
  initialEntry = "/t/tenant-northstar/apps",
  nextTenantLoader = Promise.resolve(),
  configureRuntime,
}: {
  content?: React.ReactNode;
  /** Holds the Another Me read until it settles. */
  anotherMeReady?: Promise<void>;
  initialEntry?: string;
  nextTenantLoader?: Promise<void>;
  configureRuntime?: (
    runtime: TestTeamHubRuntime,
    listRooms: Mock<TestRouteHandler>,
  ) => void;
} = {}) {
  const runtime = createTestTeamHubRuntime();

  const currentTenant = runtime.seed.tenant;
  const nextTenant = {
    ...currentTenant,
    id: "tenant-southstar",
    name: "Southstar Studio",
  };
  // A second runtime on the same seed answers the current Tenant's Room list.
  const seeded = createTestTeamHubRuntime(runtime.seed);
  const currentAnotherMe = await teamHubData(
    runtime.client.api.GET("/v0/tenants/{tenantId}/another-me", {
      params: { path: { tenantId: currentTenant.id } },
    }),
  );
  const anotherMe = vi.fn<TestRouteHandler>(async ({ params }) => {
    await anotherMeReady;
    return params.tenantId === nextTenant.id ? {} : currentAnotherMe;
  });
  runtime.server
    .on(
      "GET",
      "/v0/tenants/{tenantId}",
      ({ params }) =>
        [currentTenant, nextTenant].find(
          (tenant) => tenant.id === params.tenantId,
        ) ?? teamHubErrorResponse(404, "TENANT_NOT_FOUND"),
    )
    .on("GET", "/v0/tenants", () => ({ items: [currentTenant, nextTenant] }))
    .on("GET", "/v0/tenants/{tenantId}/another-me", anotherMe);
  const listRooms = vi.fn<TestRouteHandler>(({ params, request }) =>
    params.tenantId === nextTenant.id
      ? { items: [], page: { has_more: false } }
      : seeded.server.fetch(request),
  );
  runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", listRooms);
  const identity = runtime.seed.identity;
  configureRuntime?.(runtime, listRooms);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      { path: "/login", element: <p>Signed out</p> },
      {
        path: "/t/:tenantId",
        element: <RoomShell />,
        loader: ({ params }) =>
          params.tenantId === nextTenant.id ? nextTenantLoader : null,
        children: [{ path: "*", element: content }],
      },
    ],
    { initialEntries: [initialEntry] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <Suspense fallback={<p>Loading</p>}>
          <RouterProvider router={router} />
        </Suspense>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  // CI can take longer than the default one-second query to finish the voice chunk.
  await screen.findByRole(
    "button",
    { name: "Open Room navigation" },
    { timeout: 10_000 },
  );
  return { anotherMe, listRooms, queryClient, runtime, router, identity };
}

describe("Room shell Tenant transition", () => {
  it("resolves the new account's voice target when identity changes in the same Tenant", async () => {
    const fixture = createTestTeamHubRuntime();

    const identity = fixture.seed.identity;
    let target = await teamHubData(
      fixture.client.api.GET("/v0/tenants/{tenantId}/another-me", {
        params: { path: { tenantId: "tenant-northstar" } },
      }),
    );
    fixture.server.on("GET", "/v0/tenants/{tenantId}/another-me", () => target);
    const runtime: TeamHubRuntime = fixture;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          element: <RoomShell />,
          path: "/t/:tenantId",
          children: [
            { path: "rooms/:roomId/chat", element: <VoiceTargetProbe /> },
          ],
        },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/room-all/chat"] },
    );
    // Loading what RoomShell suspends on before rendering skips React's
    // Suspense reveal throttle, which otherwise costs the test a fixed delay.
    await Promise.all([
      queryClient.ensureQueryData(teamHubIdentityQueryOptions(runtime.client)),
      queryClient.ensureQueryData(
        teamHubTenantQueryOptions(runtime.client, "tenant-northstar"),
      ),
    ]);
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Suspense fallback={<p>Loading</p>}>
            <RouterProvider router={router} />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(
      await screen.findByText(`Voice target: ${target.room_id}`),
    ).toBeVisible();
    target = {
      ...target,
      room_id: "room-next-account",
      agent_actor_id: "actor-codex",
    };
    act(() => {
      queryClient.setQueryData(teamHubIdentityQueryKey, {
        ...identity,
        account: { ...identity.account, id: "account-next" },
      });
    });
    expect(
      await screen.findByText("Voice target: room-next-account"),
    ).toBeVisible();
  });
  it("replaces the old page with the destination loading surface immediately", async () => {
    const fixture = createTestTeamHubRuntime();

    let releaseMembers!: () => void;
    const membersLoader = new Promise<void>((resolve) => {
      releaseMembers = resolve;
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          children: [
            {
              element: <p>Current Room content</p>,
              path: "rooms/:roomId/chat",
            },
            {
              element: <p>Agent loaded</p>,
              loader: async () => membersLoader,
              path: "library",
            },
          ],
          element: <RoomShell />,
          path: "/t/:tenantId",
        },
      ],
      {
        initialEntries: ["/t/tenant-northstar/rooms/room-all/chat"],
      },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={fixture}>
          <Suspense fallback={<p>Loading workspace</p>}>
            <RouterProvider router={router} />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Current Room content")).toBeVisible();
    fireEvent.click(screen.getByRole("link", { name: "Library" }));

    expect(
      await screen.findByRole("status", { name: "Loading Library" }),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: "Library" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("link", { name: "Messages" })).not.toHaveAttribute(
      "aria-current",
    );
    expect(
      screen.queryByRole("navigation", { name: "Agent navigation" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Current Room content")).not.toBeInTheDocument();

    await act(async () => releaseMembers());
    expect(await screen.findByText("Agent loaded")).toBeVisible();
  });

  it("keeps the Settings navigation mounted while a section loads", async () => {
    const runtime = createTestTeamHubRuntime();
    const acct = runtime.seed.identity.account.id;
    localStorage.setItem(`linger.interface.v1:${acct}`, '{"mode":"expert"}');
    const router = createMemoryRouter(
      [
        {
          path: "/t/:tenantId",
          element: <RoomShell />,
          children: [
            {
              path: "rooms/:roomId/chat",
              element: <p>Current Room content</p>,
            },
            {
              path: "settings",
              element: <SettingsLayout />,
              children: [
                { path: "general", element: <p>General section</p> },
                {
                  path: "computers",
                  lazy: async () => {
                    await new Promise((resolve) => setTimeout(resolve, 50));
                    return { element: <p>Computers section</p> };
                  },
                },
              ],
            },
          ],
        },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/room-all/chat"] },
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamHubRuntimeProvider runtime={runtime}>
          <Suspense fallback={<p>Loading entire space</p>}>
            <RouterProvider router={router} />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const room = await screen.findByText(
      "Current Room content",
      {},
      { timeout: 10_000 },
    );
    fireEvent.click(await shellControl("Account menu"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Settings" }));

    const sidebar = await screen.findByRole("complementary", {
      name: "Settings navigation",
    });
    expect(room).not.toBeInTheDocument();
    expect(screen.getByText("General section")).toBeVisible();
    fireEvent.click(within(sidebar).getByRole("link", { name: "Computers" }));
    expect(
      screen.queryByRole("status", { name: /^Loading/ }),
    ).not.toBeInTheDocument();
    expect(await screen.findByText("Computers section")).toBeVisible();
    expect(
      screen.getByRole("complementary", { name: "Settings navigation" }),
    ).toBe(sidebar);
    expect(router.state.location.pathname).toBe(
      "/t/tenant-northstar/settings/computers",
    );
  });

  it("replaces a committed Room page while its query data is pending", async () => {
    const fixture = createTestTeamHubRuntime();

    let releaseRoom!: (content: string) => void;
    const pendingRoom = new Promise<string>((resolve) => {
      releaseRoom = resolve;
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          children: [
            {
              element: (
                <SuspendingRoomContent
                  loadContent={(roomId) =>
                    roomId === "room-gtm-launch"
                      ? pendingRoom
                      : Promise.resolve("Current Room content")
                  }
                />
              ),
              loader: () => null,
              path: "rooms/:roomId/chat",
            },
          ],
          element: <RoomShell />,
          path: "/t/:tenantId",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/room-all/chat"] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={fixture}>
          <Suspense fallback={<p>Loading workspace</p>}>
            <RouterProvider router={router} />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Current Room content")).toBeVisible();
    // The Room list is a lazy chunk that can settle after the Room content.
    fireEvent.click(await screen.findByRole("link", { name: "gtm-launch" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-gtm-launch/chat",
      ),
    );
    expect(router.state.navigation.state).toBe("idle");

    expect(
      screen.getByRole("status", { name: "Loading gtm-launch" }),
    ).toBeVisible();
    expect(screen.queryByText("Current Room content")).not.toBeInTheDocument();

    await act(async () => releaseRoom("Destination Room content"));
    expect(await screen.findByText("Destination Room content")).toBeVisible();
  });

  it("keeps the current page visible for search-only navigation", async () => {
    const fixture = createTestTeamHubRuntime();

    let releaseProfile!: () => void;
    const profileLoader = new Promise<void>((resolve) => {
      releaseProfile = resolve;
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          children: [
            {
              element: (
                <div>
                  <Link to="?profile=actor-codex">Open Codex profile</Link>
                  <p>Connectors remain visible</p>
                </div>
              ),
              loader: ({ request }) =>
                new URL(request.url).search ? profileLoader : null,
              path: "apps",
            },
          ],
          element: <RoomShell />,
          path: "/t/:tenantId",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/apps"] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={fixture}>
          <Suspense fallback={<p>Loading workspace</p>}>
            <RouterProvider router={router} />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Connectors remain visible")).toBeVisible();
    fireEvent.click(screen.getByRole("link", { name: "Open Codex profile" }));
    await waitFor(() => expect(router.state.navigation.state).toBe("loading"));

    expect(screen.getByText("Connectors remain visible")).toBeVisible();
    expect(
      screen.queryByRole("status", { name: "Loading Members" }),
    ).not.toBeInTheDocument();

    await act(async () => releaseProfile());
    await waitFor(() => expect(router.state.navigation.state).toBe("idle"));
  });

  it("records room.shell_visible on first shell commit", async () => {
    const markSpy = vi.spyOn(performance, "mark");
    await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });
    // The mark is a passive effect, which may run after the shell's DOM is
    // found on a loaded runner.
    await waitFor(() =>
      expect(markSpy).toHaveBeenCalledWith("room.shell_visible"),
    );
  });

  it("auto-collapses the Room list on compact 1280px laptop viewports when the right sidebar opens", async () => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
      writable: true,
    });
    try {
      function PanelProbe() {
        const shell = useOutletContext<RoomShellOutletContext>();
        return (
          <div>
            <button
              onClick={() => shell.onRightPanelOpenChange?.(true)}
              type="button"
            >
              Open right panel
            </button>
            <button
              onClick={() => shell.onRightPanelOpenChange?.(false)}
              type="button"
            >
              Close right panel
            </button>
          </div>
        );
      }

      const fixture = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const router = createMemoryRouter(
        [
          {
            children: [
              {
                element: <PanelProbe />,
                path: "rooms/:roomId/chat",
              },
            ],
            element: <RoomShell />,
            path: "/t/:tenantId",
          },
        ],
        { initialEntries: ["/t/tenant-northstar/rooms/room-all/chat"] },
      );

      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={fixture}>
            <Suspense fallback={<p>Loading workspace</p>}>
              <RouterProvider router={router} />
            </Suspense>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(await screen.findByRole("link", { name: "all" })).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Open right panel" }));
      await waitFor(() =>
        expect(screen.queryByRole("link", { name: "all" })).toBeNull(),
      );
      const showList = screen.getByRole("button", { name: "Show Chat list" });
      expect(showList).toBeVisible();

      // User can manually bring the Room list back while the right panel stays open.
      fireEvent.click(showList);
      expect(await screen.findByRole("link", { name: "all" })).toBeVisible();

      // Closing and reopening on 1280px collapses again, then closing restores automatically.
      fireEvent.click(
        screen.getByRole("button", { name: "Close right panel" }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Open right panel" }));
      await waitFor(() =>
        expect(screen.queryByRole("link", { name: "all" })).toBeNull(),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Close right panel" }),
      );
      expect(await screen.findByRole("link", { name: "all" })).toBeVisible();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalWidth,
        writable: true,
      });
    }
  });

  it.each([
    [
      "missing counts",
      { decisions: [], herdr_terminals: [], waiting_work_items: [] },
    ],
    [
      "null counts and non-array lists",
      {
        counts: null,
        decisions: null,
        herdr_terminals: "malformed",
        waiting_work_items: {},
      },
    ],
  ])(
    "stays usable when /inbox/needs-you returns %s",
    async (_label, payload) => {
      const fixture = createTestTeamHubRuntime();
      fixture.server.on(
        "GET",
        "/v0/tenants/{tenantId}/inbox/needs-you",
        () => payload,
      );
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const router = createMemoryRouter(
        [
          {
            children: [
              {
                element: <p>Shell room ready</p>,
                path: "rooms/:roomId/chat",
              },
            ],
            element: <RoomShell />,
            path: "/t/:tenantId",
          },
        ],
        { initialEntries: ["/t/tenant-northstar/rooms/room-all/chat"] },
      );

      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={fixture}>
            <Suspense fallback={<p>Loading workspace</p>}>
              <RouterProvider router={router} />
            </Suspense>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(await screen.findByText("Shell room ready")).toBeVisible();
      expect(await screen.findByRole("link", { name: "all" })).toBeVisible();
    },
  );

  it("mounts the desktop chat-list toggle after every top drag region in DOM order across expanded and collapsed states", async () => {
    const desktop = window as { lingerDesktop?: unknown };
    const storageKey = "linger:desktop-list-collapsed:chats:tenant-northstar";
    desktop.lingerDesktop = {};
    markDesktopShell();
    document.documentElement.setAttribute("data-desktop-chrome", "inset");
    localStorage.setItem(storageKey, "1");

    const assertToggleFollowsAllDragRegions = (toggle: HTMLElement) => {
      const dragSelectors = [
        ".app-primary-navigation-drag-cap",
        ".room-secondary-navigation-header",
        ".app-room-surface > .room-header",
        ".desktop-frame-bar",
      ];
      const dragRegions = dragSelectors.flatMap((selector) =>
        Array.from(document.querySelectorAll<HTMLElement>(selector)),
      );
      expect(dragRegions.length).toBeGreaterThan(0);
      for (const region of dragRegions) {
        expect(
          region.compareDocumentPosition(toggle) &
            Node.DOCUMENT_POSITION_FOLLOWING,
          `Expected chat-list toggle to follow ${region.className} in DOM order`,
        ).toBeTruthy();
      }
    };

    try {
      const fixture = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const router = createMemoryRouter(
        [
          {
            children: [
              {
                children: [
                  {
                    element: <p>Room chat body</p>,
                    path: "chat",
                  },
                ],
                element: <RoomSurface />,
                path: "rooms/:roomId",
              },
              {
                element: <p>Rooms index</p>,
                path: "rooms",
              },
            ],
            element: <RoomShell />,
            path: "/t/:tenantId",
          },
        ],
        { initialEntries: ["/t/tenant-northstar/rooms/room-all/chat"] },
      );

      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={fixture}>
            <Suspense fallback={<p>Loading workspace</p>}>
              <RouterProvider router={router} />
            </Suspense>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(await screen.findByText("Room chat body")).toBeVisible();

      const shell = document.querySelector<HTMLElement>(".app-shell");
      const overlayHost = document.querySelector<HTMLElement>(
        ".app-shell > .app-shell-top-controls",
      );
      const toggle = screen.getByTestId("chat-list-toggle");
      expect(shell).not.toBeNull();
      expect(overlayHost).not.toBeNull();
      expect(overlayHost).toContainElement(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(
        screen.queryByRole("navigation", { name: "Room navigation" }),
      ).toBeNull();

      // Collapsed state on a Room route: room header and its slot exist, and
      // the toggle follows every drag region in DOM order.
      const roomHeaderSlot = document.querySelector(
        ".app-room-surface > .room-header [data-chat-list-toggle-slot]",
      );
      expect(roomHeaderSlot).not.toBeNull();
      expect(roomHeaderSlot).toHaveAttribute("data-desktop-no-drag");
      assertToggleFollowsAllDragRegions(toggle);
      // Portaled toggle stays last in DOM for Chromium drag regions, while
      // leaving the trailing Tab slot and bridging focus after primary nav (#622).
      expect(toggle).toHaveAttribute("tabindex", "-1");
      expect(toggle).toHaveAttribute("aria-keyshortcuts", "Control+\\ Meta+\\");

      const accountMenuButton = screen.getByRole("button", {
        name: "Account menu",
      });
      accountMenuButton.focus();
      fireEvent.keyDown(accountMenuButton, { key: "Tab" });
      expect(document.activeElement).toBe(toggle);
      fireEvent.keyDown(toggle, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(accountMenuButton);

      // Expand from collapsed state via Cmd+\ shortcut as well as click.
      fireEvent.keyDown(window, { key: "\\", metaKey: true });
      expect(
        await screen.findByRole("navigation", { name: "Room navigation" }),
      ).toBeVisible();
      await waitFor(() =>
        expect(
          document.querySelector(".secondary-navigation-viewport"),
        ).toHaveAttribute("data-open", "true"),
      );
      expect(toggle).toHaveAttribute("aria-expanded", "true");

      // Forward Tab from expanded toggle moves into secondary navigation.
      toggle.focus();
      fireEvent.keyDown(toggle, { key: "Tab" });
      const secondaryNav = document.querySelector(
        ".secondary-navigation-viewport",
      );
      expect(secondaryNav).toContainElement(
        document.activeElement as HTMLElement,
      );
      fireEvent.keyDown(document.activeElement as HTMLElement, {
        key: "Tab",
        shiftKey: true,
      });
      expect(document.activeElement).toBe(toggle);

      // Collapse and expand via the persistent button, preserving focus on toggle.
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      toggle.focus();
      fireEvent.click(toggle);
      expect(
        await screen.findByRole("navigation", { name: "Room navigation" }),
      ).toBeVisible();
      await waitFor(() =>
        expect(
          document.querySelector(".secondary-navigation-viewport"),
        ).toHaveAttribute("data-open", "true"),
      );
      expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(document.activeElement).toBe(toggle);
      expect(overlayHost).toContainElement(toggle);

      // Expanded state: both secondary-nav header slot and room header slot
      // carry data-desktop-no-drag and precede the toggle in DOM order.
      const secondaryHeaderSlot = document.querySelector(
        ".room-secondary-navigation-header [data-chat-list-toggle-slot]",
      );
      expect(secondaryHeaderSlot).not.toBeNull();
      expect(secondaryHeaderSlot).toHaveAttribute("data-desktop-no-drag");
      assertToggleFollowsAllDragRegions(toggle);

      // Collapse again and navigate to /rooms (where .desktop-frame-bar is active).
      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      await act(async () => {
        await router.navigate("/t/tenant-northstar/rooms");
      });
      expect(await screen.findByText("Rooms index")).toBeVisible();
      expect(document.querySelector(".desktop-frame-bar")).not.toBeNull();
      const roomsToggle = screen.getByTestId("chat-list-toggle");
      const backButton = screen.getByTestId("nav-history-back");
      assertToggleFollowsAllDragRegions(roomsToggle);
      expect(backButton).toBeEnabled();
      expect(backButton).toHaveAttribute("tabindex", "-1");

      // Forward and reverse Tab traverse the portaled toggle -> Back group cleanly.
      accountMenuButton.focus();
      fireEvent.keyDown(accountMenuButton, { key: "Tab" });
      expect(document.activeElement).toBe(roomsToggle);
      fireEvent.keyDown(roomsToggle, { key: "Tab" });
      expect(document.activeElement).toBe(backButton);
      fireEvent.keyDown(backButton, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(roomsToggle);
      fireEvent.keyDown(roomsToggle, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(accountMenuButton);
    } finally {
      localStorage.removeItem(storageKey);
      document.documentElement.removeAttribute("data-desktop-shell");
      document.documentElement.removeAttribute("data-desktop-chrome");
      delete desktop.lingerDesktop;
    }
  });

  it("opens General settings on Cmd+, and Ctrl+, and closes open overlays", async () => {
    const { router } = await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });

    // Open the Account menu first so Cmd+, proves it dismisses overlays.
    fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
    expect(screen.getByRole("menu", { name: "Account menu" })).toBeVisible();

    fireEvent.keyDown(window, { key: ",", metaKey: true });
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/settings/general",
      ),
    );
    expect(screen.queryByRole("menu", { name: "Account menu" })).toBeNull();

    await router.navigate("/t/tenant-northstar/rooms/room-all/chat");
    fireEvent.keyDown(window, { ctrlKey: true, key: "," });
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/settings/general",
      ),
    );
  });

  it("ignores Cmd/Ctrl+, inside editable fields and while a modal dialog is open", async () => {
    const { router } = await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });

    const input = document.createElement("input");
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.append(input);
    try {
      input.focus();
      fireEvent.keyDown(input, { key: ",", metaKey: true });
      fireEvent.keyDown(input, { ctrlKey: true, key: "," });
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-all/chat",
      );

      input.blur();
      document.body.append(modal);
      fireEvent.keyDown(window, { key: ",", metaKey: true });
      fireEvent.keyDown(window, { ctrlKey: true, key: "," });
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-all/chat",
      );
    } finally {
      input.remove();
      modal.remove();
    }
  });

  it("shows the account display name beside the avatar when expanding the primary rail", async () => {
    await renderAccountShell({
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });

    const accountButton = screen.getByRole("button", { name: "Account menu" });
    expect(
      within(accountButton).queryByTestId("account-menu-display-name"),
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    expect(
      within(accountButton).getByTestId("account-menu-display-name"),
    ).toHaveTextContent("Jenny Bin");

    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(
      within(accountButton).queryByTestId("account-menu-display-name"),
    ).toBeNull();
  });

  it("renders RoomShell safely when /v0/me returns actors: null (#668)", async () => {
    await renderAccountShell({
      configureRuntime: (runtime) => {
        runtime.server.on("GET", "/v0/me", () => ({
          ...runtime.seed.identity,
          actors: null as never,
        }));
      },
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });

    expect(screen.getByText("Shell content")).toBeVisible();
    expect(screen.getByRole("button", { name: "Account menu" })).toBeVisible();
  });

  it("wires real side-chat and room subsession provenance, activity, and preferences into room notifications", async () => {
    await renderAccountShell({
      configureRuntime: (runtime) => {
        runtime.server
          .on("GET", "/v0/tenants/{tenantId}/side-chats", () => ({
            items: [
              {
                created_at: "2026-12-26T08:00:00Z",
                id: "sc_agent_bg",
                run_state: "idle",
                side_chat_of_room_id: "room-all",
                subsession_origin: "agent_spawned",
                tenant_id: "tenant-northstar",
                title: "Agent Side Chat",
                unread_message_count: 1,
                updated_at: "2026-12-26T09:00:00Z",
              },
              {
                created_at: "2026-12-26T08:00:00Z",
                id: "sc_human_chat",
                run_state: "idle",
                side_chat_of_room_id: "room-all",
                subsession_origin: "user_initiated",
                tenant_id: "tenant-northstar",
                title: "Human Side Chat",
                unread_message_count: 1,
                updated_at: "2026-12-26T09:00:00Z",
              },
            ],
          }))
          .on("GET", "/v0/account/notification-preferences", () => ({
            subsession_completion_notifications: true,
          }));
      },
      initialEntry: "/t/tenant-northstar/rooms/room-all/chat",
    });

    await waitFor(() => {
      expect(
        mentionNotification.lastProps?.subsessionOriginsByRoomId?.get(
          "sc_agent_bg",
        ),
      ).toBe("agent_spawned");
      expect(
        mentionNotification.lastProps?.subsessionOriginsByRoomId?.get(
          "sc_human_chat",
        ),
      ).toBe("user_initiated");
      expect(
        mentionNotification.lastProps?.subsessionCompletionNotifications,
      ).toBe(true);
    });
  });

  it("surfaces the on-demand critical memory alert in BOTH Everyday and Engineering modes without a full-width banner, and renders zero capsules when memory is normal", async () => {
    const desktop = window as { lingerDesktop?: Record<string, unknown> };
    const GIB = 1024 ** 3;
    const MIB = 1024 ** 2;

    for (const mode of ["simple", "expert"] as const) {
      // 1. Normal host memory (17.5 / 24 GB): zero resource or power-awake capsule.
      const normalGetHealth = vi.fn(async () => ({
        sampledAtMs: 1_765_000_000_000,
        daemonReachable: true,
        hostMemoryPressure: "normal",
        hostRamTotalBytes: 24 * GIB,
        hostRamAvailableBytes: 6.5 * GIB,
        hostRamUsedBytes: 17.5 * GIB,
        hostSwapUsedBytes: 0.4 * GIB,
        hostSwapTotalBytes: 8 * GIB,
        hostCompressedBytes: 1.2 * GIB,
        loadAvg: [1.5, 1.4, 1.2],
        activeOperationsCount: 1,
        parkedResidentsCount: 0,
        loadedModelsCount: 1,
        knownOrphanCount: 0,
        knownOrphanBytes: 0,
        reclaimableEstimateBytes: 0,
        backpressureActive: false,
        electronMemoryBytes: 340 * MIB,
        nativeServicesMemoryBytes: 260 * MIB,
        totalLingerXMemoryBytes: 1.8 * GIB,
      }));
      desktop.lingerDesktop = {
        platform: "darwin",
        resources: {
          getHealth: normalGetHealth,
          getSnapshot: vi.fn(async () => null),
          runAction: vi.fn(),
          getPolicy: vi.fn(),
          setPolicy: vi.fn(),
          exportSnapshot: vi.fn(),
        },
      };
      markDesktopShell();
      try {
        await renderAccountShell({
          configureRuntime: (runtime) => {
            localStorage.setItem(
              `linger.interface.v1:${runtime.seed.identity.account.id}`,
              JSON.stringify({ mode }),
            );
          },
          initialEntry: "/t/tenant-northstar/rooms",
        });

        await waitFor(() => {
          expect(normalGetHealth).toHaveBeenCalled();
        });
        expect(screen.queryByTestId("resource-health-capsule")).toBeNull();
        expect(screen.queryByTestId("power-awake-capsule")).toBeNull();
        cleanup();
      } finally {
        document.documentElement.removeAttribute("data-desktop-shell");
        delete desktop.lingerDesktop;
      }

      // 2. Extreme critical pressure: surfaces on-demand red alert in BOTH Everyday & Engineering.
      desktop.lingerDesktop = {
        platform: "darwin",
        resources: {
          getHealth: vi.fn(async () => ({
            sampledAtMs: 1_765_000_010_000,
            daemonReachable: true,
            hostMemoryPressure: "critical",
            hostRamTotalBytes: 24 * GIB,
            hostRamAvailableBytes: 0.9 * GIB,
            hostRamUsedBytes: 23.1 * GIB,
            hostSwapUsedBytes: 9.2 * GIB,
            hostSwapTotalBytes: 12 * GIB,
            hostCompressedBytes: 2.2 * GIB,
            loadAvg: [3.1, 2.7, 2.2],
            activeOperationsCount: 1,
            parkedResidentsCount: 1,
            loadedModelsCount: 1,
            knownOrphanCount: 2,
            knownOrphanBytes: 480 * MIB,
            reclaimableEstimateBytes: 4.5 * GIB,
            backpressureActive: true,
            electronMemoryBytes: 340 * MIB,
            nativeServicesMemoryBytes: 260 * MIB,
            totalLingerXMemoryBytes: 6.4 * GIB,
          })),
          getSnapshot: vi.fn(async () => null),
          runAction: vi.fn(),
          getPolicy: vi.fn(),
          setPolicy: vi.fn(),
          exportSnapshot: vi.fn(),
        },
      };
      markDesktopShell();
      try {
        await renderAccountShell({
          configureRuntime: (runtime) => {
            localStorage.setItem(
              `linger.interface.v1:${runtime.seed.identity.account.id}`,
              JSON.stringify({ mode }),
            );
          },
          initialEntry: "/t/tenant-northstar/rooms",
        });

        const capsules = await screen.findAllByTestId(
          "resource-health-capsule",
        );
        expect(capsules.length).toBeGreaterThan(0);
        expect(screen.queryByTestId("memory-pressure-banner")).toBeNull();
        expect(screen.queryByTestId("power-awake-capsule")).toBeNull();
        cleanup();
      } finally {
        document.documentElement.removeAttribute("data-desktop-shell");
        delete desktop.lingerDesktop;
      }
    }
  });
});
