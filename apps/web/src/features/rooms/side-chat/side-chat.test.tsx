import { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryRouter,
  MemoryRouter,
  Outlet,
  Route,
  Routes,
  useLocation,
} from "react-router";
import { RouterProvider } from "react-router/dom";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoom,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  roomMembersQueryOptions,
  roomMessagesInfiniteQueryOptions,
  roomQueryOptions,
  teamHubIdentityQueryOptions,
} from "../room-queries";
import { RoomSurface } from "../room-surface";
import { SideChatHeaderButton } from "./side-chat-header-button";
import { SideChatStrip } from "./side-chat-strip";
import {
  computeSideChatMenuPosition,
  resolveNextRoomIdAfterClose,
} from "./side-chat-strip-helpers";
import { sideChatMessages } from "./side-chat.messages";
import { isSideChatShortcut } from "./side-chat-shortcut";

const tenantId = "tenant_acme";
const directRoomId = "room_direct_1";

function makeRoom(overrides: Partial<TeamHubRoom> = {}): TeamHubRoom {
  return {
    id: directRoomId,
    tenant_id: tenantId,
    kind: "direct",
    name: "Linger",
    created_by: {
      id: "actor_human_1",
      tenant_id: tenantId,
      kind: "human",
      display_name: "Alice",
    },
    created_at: "2026-12-06T00:00:00Z",
    updated_at: "2026-12-06T00:00:00Z",
    direct_peer: {
      id: "actor_agent_1",
      tenant_id: tenantId,
      kind: "agent",
      display_name: "Linger",
    },
    direct_peer_active: true,
    ...overrides,
  };
}

function makeSideChat(
  overrides: Partial<TeamHubSideChatSummary> = {},
): TeamHubSideChatSummary {
  return {
    id: "room_sc_1",
    tenant_id: tenantId,
    side_chat_of_room_id: directRoomId,
    title: "Pricing audit",
    run_state: "idle",
    unread_message_count: 0,
    created_at: "2026-12-06T01:00:00Z",
    updated_at: "2026-12-06T01:05:00Z",
    ...overrides,
  };
}

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="current-path">{location.pathname}</div>;
}

function renderStrip({
  currentRoom,
  sideChats,
  runningRoomIds = [],
  onPatch,
  onRecap,
  onCreateSideChat = vi.fn(),
}: {
  currentRoom: TeamHubRoom;
  sideChats: TeamHubSideChatSummary[];
  runningRoomIds?: readonly string[];
  onPatch?: (args: {
    sideChatId: string;
    body: unknown;
  }) => TeamHubSideChatSummary;
  onRecap?: (args: { sideChatId: string; body: unknown }) => unknown;
  onCreateSideChat?: () => void;
}) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
    items: sideChats,
  }));
  if (onPatch) {
    runtime.server.on(
      "PATCH",
      "/v0/rooms/{roomId}/side-chats/{sideChatId}",
      ({ params, body }) => onPatch({ sideChatId: params.sideChatId!, body }),
    );
  }
  if (onRecap) {
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/side-chats/{sideChatId}/recap",
      ({ params, body }) => onRecap({ sideChatId: params.sideChatId!, body }),
    );
  }
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const initialPath = `/t/${tenantId}/rooms/${currentRoom.id}/chat`;
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={[initialPath]}>
          <Routes>
            <Route
              element={
                <>
                  <SideChatStrip
                    canCreate
                    creating={false}
                    currentRoom={currentRoom}
                    directRoomId={directRoomId}
                    mainChatLabel="Linger"
                    onCreateSideChat={onCreateSideChat}
                    runningRoomIds={runningRoomIds}
                    tenantId={tenantId}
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
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

describe("Side Chat UI", () => {
  it("matches Cmd/Ctrl+Alt+S shortcut and ignores unrelated keys or open dialogs", () => {
    expect(
      isSideChatShortcut(
        new KeyboardEvent("keydown", {
          key: "s",
          code: "KeyS",
          metaKey: true,
          altKey: true,
        }),
      ),
    ).toBe(true);
    expect(
      isSideChatShortcut(
        new KeyboardEvent("keydown", {
          key: "s",
          code: "KeyS",
          ctrlKey: true,
          altKey: true,
        }),
      ),
    ).toBe(true);
    expect(
      isSideChatShortcut(
        new KeyboardEvent("keydown", {
          key: "s",
          code: "KeyS",
          metaKey: true,
        }),
      ),
    ).toBe(false);
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.appendChild(dialog);
    expect(
      isSideChatShortcut(
        new KeyboardEvent("keydown", {
          key: "s",
          code: "KeyS",
          metaKey: true,
          altKey: true,
        }),
      ),
    ).toBe(false);
    dialog.remove();
  });

  it("shows Continue in Side Chat in MessageRow overflow menu for plain messages", async () => {
    const { MessageRow } = await import("../chat/message-row");
    const onForkToSideChat = vi.fn();
    const message = {
      id: "msg_fork_src",
      tenant_id: tenantId,
      room_id: directRoomId,
      author: {
        id: "actor_agent_1",
        tenant_id: tenantId,
        kind: "agent" as const,
        display_name: "Linger",
      },
      message_kind: "conversation" as const,
      raw_message: "Let's review pricing separately.",
      segments: [
        { type: "text" as const, content: "Let's review pricing separately." },
      ],
      attachments: [],
      created_at: "2026-12-06T00:10:00Z",
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <MessageRow
            actorDisplayNames={{
              actor_agent_1: "Linger",
              actor_human_1: "Alice",
            }}
            currentActorId="actor_human_1"
            documentMetadata={{}}
            documentTitles={{}}
            message={message}
            onCardDecision={() => undefined}
            onForkToSideChat={onForkToSideChat}
            onOpenArtifact={() => undefined}
            onOpenMessageFile={() => undefined}
            onOpenProfile={() => undefined}
            tenantId={tenantId}
            workspaceAgentIds={new Set(["actor_agent_1"])}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const moreButton = screen.getByRole("button", {
      name: /more message actions/i,
    });
    fireEvent.click(moreButton);
    const forkItem = await screen.findByRole("menuitem", {
      name: /continue in side chat/i,
    });
    fireEvent.click(forkItem);
    expect(onForkToSideChat).toHaveBeenCalledTimes(1);
    expect(onForkToSideChat).toHaveBeenCalledWith(message);
  });

  it("renders header split button in English and Chinese, aligns ghost styling, invokes onCreate, and opens archived Side Chats menu", async () => {
    const onCreate = vi.fn();
    const onOpenArchived = vi.fn();
    const { rerender } = render(
      <SideChatHeaderButton
        archivedSideChats={[{ id: "room_sc_arch_1", title: "Latency triage" }]}
        compact={false}
        creating={false}
        onCreate={onCreate}
        onOpenArchivedSideChat={onOpenArchived}
      />,
    );
    const button = screen.getByTestId("side-chat-create-button");
    expect(button.textContent).toContain("Side Chat");
    expect(button).toHaveClass(
      "bg-transparent",
      "px-1.5!",
      "gap-1!",
      "focus-visible:ring-2",
    );
    expect(button).toHaveAccessibleName("Open a new Side Chat");
    expect(button).toHaveAttribute(
      "aria-keyshortcuts",
      "Meta+Alt+S Control+Alt+S",
    );
    expect(button.getAttribute("title")).toMatch(
      /^Open a persistent Side Chat \(.+\)$/,
    );
    fireEvent.click(button);
    expect(onCreate).toHaveBeenCalledTimes(1);

    // Split dropdown exposes New Side Chat shortcut and read-only archived Side Chats.
    const menuTrigger = screen.getByTestId("side-chat-menu-trigger");
    expect(menuTrigger).toHaveClass("size-8");
    fireEvent.click(menuTrigger);
    const menu = screen.getByRole("menu", { name: "Side Chat options" });
    const newItem = within(menu).getByRole("menuitem", {
      name: /New Side Chat/,
    });
    expect(newItem.querySelector("kbd")).toHaveTextContent(/⌘⌥S|Ctrl Alt S/);
    const archivedItem = within(menu).getByRole("menuitem", {
      name: /View archived Side Chats \(1\)/,
    });
    expect(archivedItem).toHaveAttribute("data-voice-risk", "never");
    fireEvent.keyDown(archivedItem, { key: "ArrowRight" });
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Latency triage" }),
    );
    expect(onOpenArchived).toHaveBeenCalledWith("room_sc_arch_1");

    rerender(
      <SideChatHeaderButton compact creating={false} onCreate={onCreate} />,
    );
    const compactButton = screen.getByTestId("side-chat-create-button");
    expect(compactButton.textContent).toBe("");
    expect(compactButton).toHaveAccessibleName("Open a new Side Chat");
    expect(compactButton).toHaveClass(
      "ui-button-icon-compact",
      "bg-transparent",
    );
    expect(compactButton.querySelector("svg")).not.toBeNull();
    expect(compactButton.getAttribute("title")).toMatch(
      /^Open a persistent Side Chat \(.+\)$/,
    );

    rerender(
      <SideChatHeaderButton
        archivedSideChats={[{ id: "room_sc_arch_1", title: "Latency triage" }]}
        compact
        creating={false}
        menuOnly
        onCreate={onCreate}
        onOpenArchivedSideChat={onOpenArchived}
      />,
    );
    expect(screen.queryByTestId("side-chat-create-button")).toBeNull();
    const mobileMenuTrigger = screen.getByTestId("side-chat-menu-trigger");
    expect(mobileMenuTrigger).toHaveClass("size-8");
    fireEvent.click(mobileMenuTrigger);
    expect(
      within(screen.getByRole("menu", { name: "Side Chat options" })).getByRole(
        "menuitem",
        { name: /View archived Side Chats \(1\)/ },
      ),
    ).toBeInTheDocument();
    fireEvent.click(mobileMenuTrigger);

    rerender(
      <SideChatHeaderButton
        compact={false}
        creating={false}
        onCreate={onCreate}
      />,
    );
    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(screen.getByTestId("side-chat-create-button").textContent).toContain(
      zhCN.sideChat.newSideChat,
    );
  });

  it("renders running state, unread badge, archived drawer, and switches tabs", async () => {
    const scRunning = makeSideChat({
      id: "room_sc_run",
      title: "DB migration",
      run_state: "running",
      unread_message_count: 3,
    });
    const scArchived = makeSideChat({
      id: "room_sc_arch",
      title: "Old topic",
      archived_at: "2026-12-06T02:00:00Z",
    });

    renderStrip({
      currentRoom: makeRoom(),
      sideChats: [scRunning, scArchived],
    });

    const runningTab = await screen.findByTestId("side-chat-tab-room_sc_run");
    expect(runningTab.getAttribute("data-run-state")).toBe("running");
    expect(screen.getByTestId("side-chat-unread-room_sc_run").textContent).toBe(
      "3",
    );

    // Archived drawer expands to show archived side chats.
    fireEvent.click(screen.getByTestId("side-chat-archived-toggle"));
    expect(screen.getByTestId("side-chat-archived-menu").textContent).toContain(
      "Old topic",
    );

    // Clicking a side chat tab switches route immediately.
    fireEvent.click(runningTab);
    expect(screen.getByTestId("current-path").textContent).toBe(
      `/t/${tenantId}/rooms/room_sc_run/chat`,
    );
  });

  it("renames and archives an active Side Chat and navigates back to main chat", async () => {
    const active = makeSideChat({ id: "room_sc_1", title: "Draft thread" });
    const patches: Array<{ sideChatId: string; body: unknown }> = [];
    renderStrip({
      currentRoom: makeRoom({
        id: "room_sc_1",
        name: "Draft thread",
        side_chat_of_room_id: directRoomId,
      }),
      sideChats: [active],
      onPatch: (args) => {
        patches.push(args);
        const payload = args.body as { title?: string; archived?: boolean };
        return {
          ...active,
          ...(payload.title ? { title: payload.title } : {}),
          ...(payload.archived ? { archived_at: "2026-12-06T03:00:00Z" } : {}),
        };
      },
    });

    await screen.findByTestId("side-chat-actions");
    fireEvent.click(screen.getByTestId("side-chat-rename-button"));
    const input = screen.getByTestId("side-chat-rename-input");
    fireEvent.change(input, { target: { value: "Release checklist" } });
    fireEvent.click(screen.getByTestId("side-chat-rename-save"));

    await waitFor(() => {
      expect(patches).toContainEqual({
        sideChatId: "room_sc_1",
        body: { title: "Release checklist" },
      });
    });

    fireEvent.click(screen.getByTestId("side-chat-archive-button"));
    await waitFor(() => {
      expect(screen.getByTestId("current-path").textContent).toBe(
        `/t/${tenantId}/rooms/${directRoomId}/chat`,
      );
    });
  });

  it("posts recap to main chat and archives back to parent Direct Room", async () => {
    const active = makeSideChat({ id: "room_sc_1", title: "PgBouncer tuning" });
    let capturedBody: unknown;
    renderStrip({
      currentRoom: makeRoom({
        id: "room_sc_1",
        name: "PgBouncer tuning",
        side_chat_of_room_id: directRoomId,
      }),
      sideChats: [active],
      onRecap: ({ body }) => {
        capturedBody = body;
        return {
          side_chat: { ...active, archived_at: "2026-12-06T04:00:00Z" },
          message: {
            id: "msg_recap_1",
            tenant_id: tenantId,
            room_id: directRoomId,
            author: {
              id: "actor_agent_1",
              tenant_id: tenantId,
              kind: "agent",
              display_name: "Linger",
            },
            message_kind: "conversation",
            raw_message: "Use transaction mode",
            segments: [{ type: "text", content: "Use transaction mode" }],
            attachments: [],
            card_title: "Side Chat recap: PgBouncer tuning",
            created_at: "2026-12-06T04:00:00Z",
          },
        };
      },
    });

    await screen.findByTestId("side-chat-recap-button");
    fireEvent.click(screen.getByTestId("side-chat-recap-button"));
    fireEvent.change(screen.getByTestId("side-chat-recap-textarea"), {
      target: { value: "Use transaction mode." },
    });
    fireEvent.click(screen.getByTestId("side-chat-recap-submit"));

    await waitFor(() => {
      expect(capturedBody).toEqual({
        summary: "Use transaction mode.",
        archive: true,
      });
      expect(screen.getByTestId("current-path").textContent).toBe(
        `/t/${tenantId}/rooms/${directRoomId}/chat`,
      );
    });
  });

  it("renders archived side-chat menu outside overflow-x-auto and guards IME composition on rename", async () => {
    const patchSpy = vi.fn(({ body }: { sideChatId: string; body: unknown }) =>
      makeSideChat({
        id: "room_sc_active",
        title: (body as { title?: string }).title ?? "Active",
      }),
    );
    const activeSc = makeRoom({
      id: "room_sc_active",
      name: "Active side chat",
      side_chat_of_room_id: directRoomId,
    });
    renderStrip({
      currentRoom: activeSc,
      onPatch: patchSpy,
      sideChats: [
        makeSideChat({ id: "room_sc_active", title: "Active side chat" }),
        makeSideChat({
          id: "room_sc_archived",
          title: "Old thread",
          archived_at: "2026-12-06T02:00:00Z",
        }),
      ],
    });

    const toggle = await screen.findByTestId("side-chat-archived-toggle");
    fireEvent.click(toggle);
    const menu = await screen.findByTestId("side-chat-archived-menu");
    expect(menu.closest(".overflow-x-auto")).toBeNull();

    // Open inline rename and verify IME composition Enter does not submit.
    fireEvent.click(screen.getByTestId("side-chat-rename-button"));
    const input = screen.getByTestId("side-chat-rename-input");
    fireEvent.change(input, { target: { value: "zhongwen" } });

    const composingEnter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    input.dispatchEvent(composingEnter);
    expect(composingEnter.defaultPrevented).toBe(true);

    const key229 = fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(key229).toBe(false);
    expect(patchSpy).not.toHaveBeenCalled();

    // Escape during IME composition keeps the input open.
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    expect(screen.getByTestId("side-chat-rename-input")).toBeVisible();
  });

  it("has complete zh-CN translations and obeys glossary and punctuation rules", () => {
    const disallowedAgentZh = /\u667a\u80fd\u4f53/u;
    const exclamationPattern = /[!\uff01]/u;
    for (const [key, message] of Object.entries(sideChatMessages)) {
      const zhValue = (zhCN.sideChat as Record<string, string>)[key] ?? "";
      expect(zhValue.trim().length).toBeGreaterThan(0);
      expect(zhValue).not.toMatch(disallowedAgentZh);
      expect(zhValue).not.toMatch(exclamationPattern);
      expect(message.source).not.toMatch(exclamationPattern);
    }
  });

  it("pins Main chat permanently at the left, ignores middle-click, and limits its context menu to safe actions", async () => {
    const sc1 = makeSideChat({ id: "room_sc_1", title: "Alpha" });
    const sc2 = makeSideChat({ id: "room_sc_2", title: "Beta" });
    const onCreateSideChat = vi.fn();
    const archivedIds: string[] = [];

    renderStrip({
      currentRoom: makeRoom({
        id: "room_sc_1",
        name: "Alpha",
        side_chat_of_room_id: directRoomId,
      }),
      sideChats: [sc1, sc2],
      onCreateSideChat,
      onPatch: ({ sideChatId, body }) => {
        const payload = body as { archived?: boolean };
        if (payload.archived) archivedIds.push(sideChatId);
        return makeSideChat({
          id: sideChatId,
          archived_at: payload.archived ? "2026-12-06T03:00:00Z" : undefined,
        });
      },
    });

    await screen.findByTestId("side-chat-tab-room_sc_1");
    const pinnedWrapper = screen.getByTestId("side-chat-main-pinned");
    expect(pinnedWrapper).toHaveClass("sticky", "left-0", "bg-app-surface");
    expect(screen.getByTestId("side-chat-main-pin-icon")).toBeInTheDocument();
    expect(screen.getByTestId("side-chat-main-divider")).toBeInTheDocument();

    const mainTab = screen.getByTestId("side-chat-tab-main");
    expect(mainTab.getAttribute("data-pinned")).toBe("true");
    expect(
      screen.queryByTestId(`side-chat-tab-close-${directRoomId}`),
    ).not.toBeInTheDocument();

    // Middle-click on Main chat is ignored and never closes or archives it.
    fireEvent(
      mainTab,
      new MouseEvent("auxclick", {
        bubbles: true,
        cancelable: true,
        button: 1,
      }),
    );
    expect(archivedIds).toEqual([]);

    // Right-click on Main chat offers only safe actions: New Side Chat + Close all Side Chats.
    fireEvent.contextMenu(mainTab, { clientX: 40, clientY: 50 });
    const menu = await screen.findByTestId("side-chat-context-menu");
    expect(menu.closest(".overflow-x-auto")).toBeNull();
    expect(screen.getByTestId("side-chat-context-new")).toBeVisible();
    const closeAllItem = screen.getByTestId("side-chat-context-close-all");
    expect(closeAllItem).toBeVisible();
    expect(closeAllItem.getAttribute("data-voice-risk")).toBe("never");
    expect(
      screen.queryByTestId("side-chat-context-close"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("side-chat-context-rename"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("side-chat-context-close-others"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("side-chat-context-new"));
    expect(onCreateSideChat).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByTestId("side-chat-context-menu"),
    ).not.toBeInTheDocument();

    // Close all Side Chats archives every active Side Chat and returns to Main chat.
    fireEvent.contextMenu(mainTab, { clientX: 40, clientY: 50 });
    fireEvent.click(await screen.findByTestId("side-chat-context-close-all"));

    await waitFor(() => {
      expect(archivedIds.sort()).toEqual(["room_sc_1", "room_sc_2"]);
      expect(screen.getByTestId("current-path").textContent).toBe(
        `/t/${tenantId}/rooms/${directRoomId}/chat`,
      );
    });
  });

  it("hides SideChatStrip on Main chat when only archived Side Chats exist and omits Close all while viewing an archived Side Chat", async () => {
    const archived = makeSideChat({
      id: "room_sc_arch",
      title: "Archived note",
      archived_at: "2026-12-06T02:00:00Z",
    });

    const first = renderStrip({
      currentRoom: makeRoom(),
      sideChats: [archived],
    });
    await waitFor(() => {
      expect(screen.queryByTestId("side-chat-strip")).not.toBeInTheDocument();
    });
    first.unmount();

    renderStrip({
      currentRoom: makeRoom({
        id: archived.id,
        name: archived.title,
        side_chat_of_room_id: "room_dm_1",
        archived_at: archived.archived_at,
      }),
      sideChats: [archived],
    });

    const mainTab = await screen.findByTestId("side-chat-tab-main");
    fireEvent.contextMenu(mainTab, { clientX: 40, clientY: 50 });
    expect(await screen.findByTestId("side-chat-context-new")).toBeVisible();
    expect(
      screen.queryByTestId("side-chat-context-close-all"),
    ).not.toBeInTheDocument();
  });

  it("closes an inactive tab via its direct close button without switching into it", async () => {
    const sc1 = makeSideChat({ id: "room_sc_1", title: "Active tab" });
    const sc2 = makeSideChat({ id: "room_sc_2", title: "Background tab" });
    const patches: Array<{ sideChatId: string; body: unknown }> = [];

    renderStrip({
      currentRoom: makeRoom({
        id: "room_sc_1",
        name: "Active tab",
        side_chat_of_room_id: directRoomId,
      }),
      sideChats: [sc1, sc2],
      onPatch: (args) => {
        patches.push(args);
        return makeSideChat({
          id: args.sideChatId,
          archived_at: "2026-12-06T03:00:00Z",
        });
      },
    });

    const closeBtn = await screen.findByTestId("side-chat-tab-close-room_sc_2");
    expect(closeBtn.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(closeBtn);

    await waitFor(() => {
      expect(patches).toEqual([
        { sideChatId: "room_sc_2", body: { archived: true } },
      ]);
    });
    // Still on room_sc_1; clicking x stopped propagation and did not navigate to room_sc_2.
    expect(screen.getByTestId("current-path").textContent).toBe(
      `/t/${tenantId}/rooms/room_sc_1/chat`,
    );
  });

  it("navigates to an adjacent active Side Chat when closing the currently active tab", async () => {
    const sc1 = makeSideChat({ id: "room_sc_1", title: "First" });
    const sc2 = makeSideChat({ id: "room_sc_2", title: "Second" });
    const sc3 = makeSideChat({ id: "room_sc_3", title: "Third" });

    renderStrip({
      currentRoom: makeRoom({
        id: "room_sc_2",
        name: "Second",
        side_chat_of_room_id: directRoomId,
      }),
      sideChats: [sc1, sc2, sc3],
      onPatch: ({ sideChatId }) =>
        makeSideChat({
          id: sideChatId,
          archived_at: "2026-12-06T03:00:00Z",
        }),
    });

    const closeMiddle = await screen.findByTestId(
      "side-chat-tab-close-room_sc_2",
    );
    fireEvent.click(closeMiddle);

    await waitFor(() => {
      expect(screen.getByTestId("current-path").textContent).toBe(
        `/t/${tenantId}/rooms/room_sc_3/chat`,
      );
    });
  });

  it("resolves adjacent tab or Main chat fallback deterministically across close scenarios", () => {
    const tabs = [
      makeSideChat({ id: "sc_1", title: "One" }),
      makeSideChat({ id: "sc_2", title: "Two" }),
      makeSideChat({ id: "sc_3", title: "Three" }),
    ];
    // Closing inactive tab keeps current route.
    expect(
      resolveNextRoomIdAfterClose(
        tabs,
        new Set(["sc_2"]),
        "sc_1",
        directRoomId,
      ),
    ).toBeNull();
    // Closing first active tab advances to right neighbor.
    expect(
      resolveNextRoomIdAfterClose(
        tabs,
        new Set(["sc_1"]),
        "sc_1",
        directRoomId,
      ),
    ).toBe("sc_2");
    // Closing middle active tab advances to right neighbor.
    expect(
      resolveNextRoomIdAfterClose(
        tabs,
        new Set(["sc_2"]),
        "sc_2",
        directRoomId,
      ),
    ).toBe("sc_3");
    // Closing last active tab moves to left neighbor.
    expect(
      resolveNextRoomIdAfterClose(
        tabs,
        new Set(["sc_3"]),
        "sc_3",
        directRoomId,
      ),
    ).toBe("sc_2");
    // Closing only active tab falls back to Main chat.
    expect(
      resolveNextRoomIdAfterClose(
        [tabs[0]!],
        new Set(["sc_1"]),
        "sc_1",
        directRoomId,
      ),
    ).toBe(directRoomId);
    // Closing others while viewing one of the closed tabs navigates to the surviving tab.
    expect(
      resolveNextRoomIdAfterClose(
        tabs,
        new Set(["sc_1", "sc_3"]),
        "sc_1",
        directRoomId,
      ),
    ).toBe("sc_2");
  });

  it("closes an active Side Chat tab on middle-click and ignores non-middle auxClick or archived tabs", async () => {
    const active = makeSideChat({ id: "room_sc_1", title: "Middle close" });
    const archived = makeSideChat({
      id: "room_sc_arch",
      title: "Archived tab",
      archived_at: "2026-12-06T02:00:00Z",
    });
    const patches: Array<{ sideChatId: string; body: unknown }> = [];

    renderStrip({
      currentRoom: makeRoom({
        id: "room_sc_arch",
        name: "Archived tab",
        archived_at: "2026-12-06T02:00:00Z",
        side_chat_of_room_id: directRoomId,
      }),
      sideChats: [active, archived],
      onPatch: (args) => {
        patches.push(args);
        return makeSideChat({
          id: args.sideChatId,
          archived_at: "2026-12-06T03:00:00Z",
        });
      },
    });

    const activeTab = await screen.findByTestId("side-chat-tab-room_sc_1");
    const archivedTab = await screen.findByTestId("side-chat-tab-room_sc_arch");

    // Non-middle button (2) and middle-click on archived tab do nothing.
    fireEvent(
      activeTab,
      new MouseEvent("auxclick", {
        bubbles: true,
        cancelable: true,
        button: 2,
      }),
    );
    fireEvent(
      archivedTab,
      new MouseEvent("auxclick", {
        bubbles: true,
        cancelable: true,
        button: 1,
      }),
    );
    expect(patches).toEqual([]);

    // Middle-click (button 1) on active Side Chat archives it directly.
    fireEvent(
      activeTab,
      new MouseEvent("auxclick", {
        bubbles: true,
        cancelable: true,
        button: 1,
      }),
    );
    await waitFor(() => {
      expect(patches).toEqual([
        { sideChatId: "room_sc_1", body: { archived: true } },
      ]);
    });
  });

  it("supports Rename, Recap to main, Close, and Close other Side Chats from tab context menu on any tab", async () => {
    const sc1 = makeSideChat({ id: "room_sc_1", title: "Pricing audit" });
    const sc2 = makeSideChat({ id: "room_sc_2", title: "Migration plan" });
    const sc3 = makeSideChat({ id: "room_sc_3", title: "Launch notes" });
    const patches: Array<{ sideChatId: string; body: unknown }> = [];
    const recaps: Array<{ sideChatId: string; body: unknown }> = [];

    renderStrip({
      currentRoom: makeRoom(), // Currently viewing Main chat!
      sideChats: [sc1, sc2, sc3],
      onPatch: (args) => {
        patches.push(args);
        const payload = args.body as { title?: string; archived?: boolean };
        return makeSideChat({
          id: args.sideChatId,
          title: payload.title ?? "Updated",
          archived_at: payload.archived ? "2026-12-06T03:00:00Z" : undefined,
        });
      },
      onRecap: (args) => {
        recaps.push(args);
        return {
          side_chat: { ...sc2, archived_at: "2026-12-06T04:00:00Z" },
          message: {
            id: "msg_recap_ctx",
            tenant_id: tenantId,
            room_id: directRoomId,
            author: {
              id: "actor_agent_1",
              tenant_id: tenantId,
              kind: "agent",
              display_name: "Linger",
            },
            message_kind: "conversation",
            raw_message: "Ship step 1 first.",
            segments: [{ type: "text", content: "Ship step 1 first." }],
            attachments: [],
            created_at: "2026-12-06T04:00:00Z",
          },
        };
      },
    });

    const tab2 = await screen.findByTestId("side-chat-tab-room_sc_2");

    // 1. Right-click inactive tab -> Rename works directly even while on Main chat.
    fireEvent.contextMenu(tab2, { clientX: 120, clientY: 60 });
    const closeItem = await screen.findByTestId("side-chat-context-close");
    const closeOthersItem = screen.getByTestId(
      "side-chat-context-close-others",
    );
    expect(closeItem.getAttribute("data-voice-risk")).toBe("never");
    expect(closeOthersItem.getAttribute("data-voice-risk")).toBe("never");

    fireEvent.click(screen.getByTestId("side-chat-context-rename"));
    const renameInput = await screen.findByTestId("side-chat-rename-input");
    expect((renameInput as HTMLInputElement).value).toBe("Migration plan");
    fireEvent.change(renameInput, { target: { value: "Migration v2" } });
    fireEvent.click(screen.getByTestId("side-chat-rename-save"));

    await waitFor(() => {
      expect(patches).toContainEqual({
        sideChatId: "room_sc_2",
        body: { title: "Migration v2" },
      });
    });
    expect(screen.getByTestId("current-path").textContent).toBe(
      `/t/${tenantId}/rooms/${directRoomId}/chat`,
    );

    // 2. Right-click inactive tab -> Recap to main targets THAT tab.
    fireEvent.contextMenu(tab2, { clientX: 120, clientY: 60 });
    fireEvent.click(await screen.findByTestId("side-chat-context-recap"));
    expect(screen.getByTestId("side-chat-recap-target").textContent).toBe(
      "Migration plan",
    );
    fireEvent.change(screen.getByTestId("side-chat-recap-textarea"), {
      target: { value: "Ship step 1 first." },
    });
    fireEvent.click(screen.getByTestId("side-chat-recap-submit"));

    await waitFor(() => {
      expect(recaps).toEqual([
        {
          sideChatId: "room_sc_2",
          body: { summary: "Ship step 1 first.", archive: true },
        },
      ]);
    });

    // 3. Right-click tab 2 -> Close other Side Chats archives sc1 and sc3, never sc2 or Main chat.
    patches.length = 0;
    fireEvent.contextMenu(tab2, { clientX: 120, clientY: 60 });
    fireEvent.click(
      await screen.findByTestId("side-chat-context-close-others"),
    );

    await waitFor(() => {
      const archivedTargets = patches
        .filter((entry) => (entry.body as { archived?: boolean }).archived)
        .map((entry) => entry.sideChatId)
        .sort();
      expect(archivedTargets).toEqual(["room_sc_1", "room_sc_3"]);
    });
  });

  it("hides Close other Side Chats when only one active Side Chat exists and dismisses menu on Escape and outside click", async () => {
    const onlyActive = makeSideChat({ id: "room_sc_only", title: "Solo tab" });

    renderStrip({
      currentRoom: makeRoom(),
      sideChats: [onlyActive],
    });

    const tab = await screen.findByTestId("side-chat-tab-room_sc_only");
    fireEvent.contextMenu(tab, { clientX: 100, clientY: 60 });

    const menu = await screen.findByTestId("side-chat-context-menu");
    expect(menu).toBeVisible();
    expect(
      screen.queryByTestId("side-chat-context-close-others"),
    ).not.toBeInTheDocument();

    // Arrow navigation moves across menuitems.
    const renameItem = screen.getByTestId("side-chat-context-rename");
    const recapItem = screen.getByTestId("side-chat-context-recap");
    expect(document.activeElement).toBe(renameItem);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(recapItem);

    // Escape closes the menu and restores focus to the tab trigger.
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(
      screen.queryByTestId("side-chat-context-menu"),
    ).not.toBeInTheDocument();
    expect(document.activeElement).toBe(tab);

    // Reopen and dismiss via outside pointerdown.
    fireEvent.contextMenu(tab, { clientX: 100, clientY: 60 });
    expect(await screen.findByTestId("side-chat-context-menu")).toBeVisible();
    fireEvent.pointerDown(document.body);
    expect(
      screen.queryByTestId("side-chat-context-menu"),
    ).not.toBeInTheDocument();
  });

  it("clamps context menu coordinates inside the viewport on right and bottom edges", () => {
    const normal = computeSideChatMenuPosition(
      { x: 100, y: 120 },
      { width: 220, height: 160 },
      { width: 1280, height: 800 },
    );
    expect(normal).toEqual({ left: 100, side: "bottom", top: 120 });

    const nearBottomRight = computeSideChatMenuPosition(
      { x: 1270, y: 790 },
      { width: 220, height: 160 },
      { width: 1280, height: 800 },
    );
    expect(nearBottomRight.left + 220).toBeLessThanOrEqual(1280 - 8);
    expect(nearBottomRight.top + 160).toBeLessThanOrEqual(800 - 8);
    expect(nearBottomRight.side).toBe("top");

    const tinyViewport = computeSideChatMenuPosition(
      { x: 10, y: 10 },
      { width: 240, height: 180 },
      { width: 200, height: 150 },
    );
    expect(tinyViewport.left).toBe(8);
    expect(tinyViewport.top).toBe(8);
  });

  it("uses container-aware strip layout so right-side actions stay compact without clipping", async () => {
    const active = makeSideChat({ id: "room_sc_1", title: "Compact check" });
    const archived = makeSideChat({
      id: "room_sc_arch",
      title: "Archived check",
      archived_at: "2026-12-06T02:00:00Z",
    });

    renderStrip({
      currentRoom: makeRoom({
        id: "room_sc_1",
        name: "Compact check",
        side_chat_of_room_id: directRoomId,
      }),
      sideChats: [active, archived],
    });

    const strip = await screen.findByTestId("side-chat-strip");
    expect(strip).toHaveClass("@container", "min-w-0", "w-full");
    expect(
      await screen.findByTestId("side-chat-archived-toggle"),
    ).toBeVisible();
    expect(screen.getByTestId("side-chat-rename-button")).toHaveAttribute(
      "aria-label",
      "Rename Compact check",
    );
    expect(screen.getByTestId("side-chat-recap-button")).toHaveAttribute(
      "aria-label",
      "Recap Compact check",
    );
    const archiveBtn = screen.getByTestId("side-chat-archive-button");
    expect(archiveBtn).toHaveAttribute("aria-label", "Archive Compact check");
    expect(archiveBtn.getAttribute("data-voice-risk")).toBe("never");
  });

  describe("RoomHeader + SideChatStrip deduplication", () => {
    async function renderDirectRoomSurface({
      roomOverrides,
      sideChats,
    }: {
      roomOverrides?: Partial<TeamHubRoom>;
      sideChats: TeamHubSideChatSummary[];
    }) {
      const runtime = createTestTeamHubRuntime();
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
      const targetRoom: TeamHubRoom = {
        ...baseRoom,
        ...roomOverrides,
      };
      const targetTenantId = targetRoom.tenant_id;
      runtime.server.on("GET", "/v0/rooms/{roomId}", () => targetRoom);
      runtime.server.on("GET", "/v0/rooms/{roomId}/members", () => ({
        ...baseMembers,
        items: baseMembers.items.map((member) => ({
          ...member,
          room_id: targetRoom.id,
        })),
      }));
      runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
        items: [],
        page: { has_more: false },
        snapshot_room_seq: 0,
      }));
      runtime.server.on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
        items: sideChats,
      }));

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      await Promise.all([
        queryClient.ensureQueryData(
          roomQueryOptions(runtime.client, targetTenantId, targetRoom.id),
        ),
        queryClient.ensureQueryData(
          roomMembersQueryOptions(
            runtime.client,
            targetTenantId,
            targetRoom.id,
          ),
        ),
        queryClient.ensureInfiniteQueryData(
          roomMessagesInfiniteQueryOptions(
            runtime.client,
            targetTenantId,
            targetRoom.id,
          ),
        ),
        queryClient.ensureQueryData(
          teamHubIdentityQueryOptions(runtime.client),
        ),
      ]);

      const router = createMemoryRouter(
        [
          {
            element: <Outlet context={{}} />,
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
        {
          initialEntries: [`/t/${targetTenantId}/rooms/${targetRoom.id}/chat`],
        },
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

    it("keeps the top-right + Side Chat button when a direct chat has no Side Chats", async () => {
      const router = await renderDirectRoomSurface({ sideChats: [] });
      try {
        expect(
          await screen.findByTestId("side-chat-create-button"),
        ).toBeVisible();
        expect(screen.queryByTestId("side-chat-strip")).not.toBeInTheDocument();
      } finally {
        router.dispose();
      }
    });

    it("hides the top-right + Side Chat button when an active Side Chat exists", async () => {
      const router = await renderDirectRoomSurface({
        sideChats: [
          makeSideChat({
            id: "room_sc_active",
            side_chat_of_room_id: "room-dm-codex",
            tenant_id: "tenant-northstar",
            title: "Active branch",
          }),
        ],
      });
      try {
        expect(await screen.findByTestId("side-chat-strip")).toBeVisible();
        expect(screen.getByTestId("side-chat-strip-add")).toBeVisible();
        expect(
          screen.queryByTestId("side-chat-create-button"),
        ).not.toBeInTheDocument();
      } finally {
        router.dispose();
      }
    });

    it("hides SideChatStrip, keeps Side Chat split button in header, and moves archived Side Chats out of header overflow menu into the Side Chat split dropdown", async () => {
      const router = await renderDirectRoomSurface({
        sideChats: [
          makeSideChat({
            id: "room_sc_arch",
            side_chat_of_room_id: "room-dm-codex",
            tenant_id: "tenant-northstar",
            title: "Archived branch",
            archived_at: "2026-12-06T02:00:00Z",
          }),
        ],
      });
      try {
        expect(
          await screen.findByTestId("side-chat-create-button"),
        ).toBeVisible();
        expect(screen.queryByTestId("side-chat-strip")).not.toBeInTheDocument();

        // Archived Side Chats must NOT appear inside RoomHeaderMenu ("...").
        fireEvent.click(
          screen.getByRole("button", { name: "More actions for Codex" }),
        );
        const headerMenu = await screen.findByRole("menu", {
          name: "More actions for Codex",
        });
        expect(
          within(headerMenu).queryByRole("menuitem", { name: /Archived/i }),
        ).toBeNull();
        fireEvent.keyDown(headerMenu, { key: "Escape" });

        // They live in the Side Chat split button dropdown with history semantics.
        fireEvent.click(screen.getByTestId("side-chat-menu-trigger"));
        const sideChatMenu = await screen.findByRole("menu", {
          name: "Side Chat options",
        });
        const viewArchived = within(sideChatMenu).getByRole("menuitem", {
          name: /View archived Side Chats \(1\)/,
        });
        expect(viewArchived).toBeVisible();
        expect(viewArchived).toHaveAttribute("data-voice-risk", "never");
        fireEvent.keyDown(viewArchived, { key: "ArrowRight" });
        expect(
          await screen.findByRole("menuitem", { name: "Archived branch" }),
        ).toBeVisible();
      } finally {
        router.dispose();
      }
    });

    it("hides the top-right + Side Chat button when currently viewing a Side Chat", async () => {
      const router = await renderDirectRoomSurface({
        roomOverrides: {
          id: "room_sc_viewing",
          name: "Viewing branch",
          side_chat_of_room_id: "room-dm-codex",
        },
        sideChats: [
          makeSideChat({
            id: "room_sc_viewing",
            side_chat_of_room_id: "room-dm-codex",
            tenant_id: "tenant-northstar",
            title: "Viewing branch",
          }),
        ],
      });
      try {
        expect(await screen.findByTestId("side-chat-strip")).toBeVisible();
        expect(
          screen.queryByTestId("side-chat-create-button"),
        ).not.toBeInTheDocument();
      } finally {
        router.dispose();
      }
    });

    it("excludes stealth /btw cabins from SideChatStrip and keeps the header Side Chat button visible", async () => {
      const router = await renderDirectRoomSurface({
        sideChats: [
          makeSideChat({
            id: "room_btw_hidden",
            side_chat_of_room_id: "room-dm-codex",
            side_chat_kind: "btw",
            memory_excluded: true,
            mute_notifications: true,
            tenant_id: "tenant-northstar",
            title: "/btw Side Cabin",
          }),
        ],
      });
      try {
        expect(
          await screen.findByTestId("side-chat-create-button"),
        ).toBeVisible();
        expect(screen.queryByTestId("side-chat-strip")).not.toBeInTheDocument();
      } finally {
        router.dispose();
      }
    });
  });

  it("does not yank the user away when they navigate to another Room while a single or batch close is in flight (#723)", async () => {
    const sc1 = makeSideChat({ id: "room_sc_1", title: "Branch One" });
    const sc2 = makeSideChat({ id: "room_sc_2", title: "Branch Two" });

    let resolvePatch!: (value: TeamHubSideChatSummary) => void;
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
        items: [sc1, sc2],
      }))
      .on(
        "PATCH",
        "/v0/rooms/{roomId}/side-chats/{sideChatId}",
        () =>
          new Promise<TeamHubSideChatSummary>((resolve) => {
            resolvePatch = resolve;
          }),
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createMemoryRouter(
      [
        {
          element: (
            <>
              <SideChatStrip
                canCreate
                creating={false}
                currentRoom={makeRoom({
                  id: "room_sc_1",
                  name: "Branch One",
                  side_chat_of_room_id: directRoomId,
                })}
                directRoomId={directRoomId}
                mainChatLabel="Linger"
                onCreateSideChat={vi.fn()}
                runningRoomIds={[]}
                tenantId={tenantId}
              />
              <LocationProbe />
            </>
          ),
          path: "/t/:tenantId/rooms/room_sc_1/chat",
        },
        {
          element: <LocationProbe />,
          path: "/t/:tenantId/rooms/room_all/chat",
        },
        {
          element: <LocationProbe />,
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: [`/t/${tenantId}/rooms/room_sc_1/chat`] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      const closeBtn = await screen.findByTestId(
        "side-chat-tab-close-room_sc_1",
      );
      fireEvent.click(closeBtn);

      // Navigate away to another Room while PATCH is still in flight
      await act(async () => {
        await router.navigate(`/t/${tenantId}/rooms/room_all/chat`);
      });
      expect(screen.getByTestId("current-path").textContent).toBe(
        `/t/${tenantId}/rooms/room_all/chat`,
      );

      // Late PATCH response resolves -> must NOT yank user back to room_sc_2
      await act(async () => {
        resolvePatch({ ...sc1, archived_at: "2026-12-09T09:00:00Z" });
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(
          `/t/${tenantId}/rooms/room_all/chat`,
        );
      });
    } finally {
      router.dispose();
    }
  });

  it("does not yank the user away when they switch tabs while batch archive is in flight, exposes accessible close hit targets, and guards rename double-submit and Escape propagation (#723)", async () => {
    const sc1 = makeSideChat({ id: "room_sc_1", title: "Branch One" });
    const sc2 = makeSideChat({ id: "room_sc_2", title: "Branch Two" });

    const patchResolvers: Array<(value: TeamHubSideChatSummary) => void> = [];
    let renamePatchCount = 0;
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
        items: [sc1, sc2],
      }))
      .on(
        "PATCH",
        "/v0/rooms/{roomId}/side-chats/{sideChatId}",
        ({ params, body }) => {
          const payload = body as { archived?: boolean; title?: string };
          if (payload.title !== undefined) {
            renamePatchCount += 1;
            return new Promise<TeamHubSideChatSummary>((resolve) => {
              patchResolvers.push(resolve);
            });
          }
          return new Promise<TeamHubSideChatSummary>((resolve) => {
            patchResolvers.push(resolve);
          }).then((val) => ({
            ...val,
            id: params.sideChatId!,
          }));
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const parentKeyDown = vi.fn();
    window.addEventListener("keydown", parentKeyDown);
    const router = createMemoryRouter(
      [
        {
          element: (
            <div>
              <SideChatStrip
                canCreate
                creating={false}
                currentRoom={makeRoom({
                  id: "room_sc_1",
                  name: "Branch One",
                  side_chat_of_room_id: directRoomId,
                })}
                directRoomId={directRoomId}
                mainChatLabel="Linger"
                onCreateSideChat={vi.fn()}
                runningRoomIds={[]}
                tenantId={tenantId}
              />
              <LocationProbe />
            </div>
          ),
          path: "/t/:tenantId/rooms/:roomId/chat",
        },
      ],
      { initialEntries: [`/t/${tenantId}/rooms/room_sc_1/chat`] },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      // Inactive tab close button has touch-friendly 36px / desktop 28px sizing and mobile/coarse visibility
      const inactiveCloseBtn = await screen.findByTestId(
        "side-chat-tab-close-room_sc_2",
      );
      expect(inactiveCloseBtn).toHaveClass(
        "size-9",
        "sm:size-7",
        "pointer-coarse:size-9",
        "opacity-80",
        "pointer-coarse:opacity-80",
      );

      // Inline rename Escape stops propagation and calls preventDefault
      fireEvent.click(screen.getByTestId("side-chat-rename-button"));
      const renameInput = screen.getByTestId("side-chat-rename-input");
      const escEvent = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Escape",
      });
      act(() => {
        renameInput.dispatchEvent(escEvent);
      });
      expect(escEvent.defaultPrevented).toBe(true);
      expect(parentKeyDown).not.toHaveBeenCalled();
      expect(screen.queryByTestId("side-chat-rename-input")).toBeNull();

      // Rapid double submit during rename sends only ONE PATCH
      fireEvent.click(screen.getByTestId("side-chat-rename-button"));
      const inputAgain = screen.getByTestId("side-chat-rename-input");
      fireEvent.change(inputAgain, { target: { value: "Renamed Once" } });
      const form = inputAgain.closest("form")!;
      fireEvent.submit(form);
      fireEvent.submit(form);
      await waitFor(() => {
        expect(renamePatchCount).toBe(1);
      });
      // Another submit while PATCH is still pending must still be ignored
      fireEvent.submit(form);
      expect(renamePatchCount).toBe(1);

      // Finish rename mutation so mutating clears
      await act(async () => {
        patchResolvers.shift()?.({ ...sc1, title: "Renamed Once" });
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(screen.queryByTestId("side-chat-rename-input")).toBeNull();
      });

      // Batch archive ("Close all") from main tab context menu, then switch route to room_other before responses resolve
      fireEvent.contextMenu(screen.getByTestId("side-chat-tab-main"));
      fireEvent.click(await screen.findByTestId("side-chat-context-close-all"));

      await act(async () => {
        await router.navigate(`/t/${tenantId}/rooms/room_other/chat`);
      });

      await act(async () => {
        while (patchResolvers.length > 0) {
          patchResolvers.shift()?.({
            ...sc1,
            archived_at: "2026-12-09T09:05:00Z",
          });
        }
        await Promise.resolve();
      });

      expect(router.state.location.pathname).toBe(
        `/t/${tenantId}/rooms/room_other/chat`,
      );
    } finally {
      window.removeEventListener("keydown", parentKeyDown);
      router.dispose();
    }
  });
});
