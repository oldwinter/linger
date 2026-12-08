import { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoom,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { SideChatHeaderButton } from "./side-chat-header-button";
import { SideChatStrip } from "./side-chat-strip";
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

  it("renders header create button in English and Chinese and invokes onCreate", async () => {
    const onCreate = vi.fn();
    render(
      <SideChatHeaderButton
        compact={false}
        creating={false}
        onCreate={onCreate}
      />,
    );
    const button = screen.getByTestId("side-chat-create-button");
    expect(button.textContent).toContain("Side Chat");
    fireEvent.click(button);
    expect(onCreate).toHaveBeenCalledTimes(1);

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

  it("has complete zh-CN translations for every sideChat message key", () => {
    for (const key of Object.keys(sideChatMessages)) {
      expect(
        (zhCN.sideChat as Record<string, string>)[key]?.trim().length ?? 0,
      ).toBeGreaterThan(0);
    }
  });
});
