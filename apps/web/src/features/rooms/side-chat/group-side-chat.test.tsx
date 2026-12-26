import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubRoom,
  TeamHubRoomMember,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { MessageTimelineEmptyState } from "../chat/message-timeline-placeholders";
import { SideChatStrip } from "./side-chat-strip";

const tenantId = "tenant_acme";
const groupRoomId = "room_group_1";

const alphaAgent: TeamHubActorRef = {
  id: "actor_agent_alpha",
  tenant_id: tenantId,
  kind: "agent",
  display_name: "Alpha Bot",
};

const betaAgent: TeamHubActorRef = {
  id: "actor_agent_beta",
  tenant_id: tenantId,
  kind: "agent",
  display_name: "Beta Bot",
};

const aliceHuman: TeamHubActorRef = {
  id: "actor_human_alice",
  tenant_id: tenantId,
  kind: "human",
  display_name: "Alice",
};

const groupMembers: TeamHubRoomMember[] = [
  {
    room_id: groupRoomId,
    actor: aliceHuman,
    role: "owner",
    added_by: aliceHuman,
    joined_at: "2026-12-06T00:00:00Z",
    updated_at: "2026-12-06T00:00:00Z",
  },
  {
    room_id: groupRoomId,
    actor: alphaAgent,
    role: "member",
    added_by: aliceHuman,
    joined_at: "2026-12-06T00:00:00Z",
    updated_at: "2026-12-06T00:00:00Z",
  },
  {
    room_id: groupRoomId,
    actor: betaAgent,
    role: "member",
    added_by: aliceHuman,
    joined_at: "2026-12-06T00:00:00Z",
    updated_at: "2026-12-06T00:00:00Z",
  },
];

function makeGroupRoom(overrides: Partial<TeamHubRoom> = {}): TeamHubRoom {
  return {
    id: groupRoomId,
    tenant_id: tenantId,
    kind: "room",
    name: "Release Squad",
    created_by: aliceHuman,
    created_at: "2026-12-06T00:00:00Z",
    updated_at: "2026-12-06T00:00:00Z",
    ...overrides,
  };
}

function makeGroupThread(
  overrides: Partial<TeamHubSideChatSummary> = {},
): TeamHubSideChatSummary {
  return {
    id: "room_group_sc_1",
    tenant_id: tenantId,
    side_chat_of_room_id: groupRoomId,
    side_chat_kind: "standard",
    title: "New thread",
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

function renderGroupStrip({
  currentRoom,
  sideChats,
  onCreateSideChat = vi.fn(),
  onPatch,
}: {
  currentRoom: TeamHubRoom;
  sideChats: TeamHubSideChatSummary[];
  onCreateSideChat?: () => void;
  onPatch?: (args: {
    sideChatId: string;
    body: unknown;
  }) => TeamHubSideChatSummary;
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
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter
          initialEntries={[`/t/${tenantId}/rooms/${currentRoom.id}/chat`]}
        >
          <Routes>
            <Route
              path="/t/:tenantId/rooms/:roomId/chat"
              element={
                <>
                  <SideChatStrip
                    canCreate
                    creating={false}
                    currentRoom={currentRoom}
                    directRoomId={groupRoomId}
                    mainChatLabel="Release Squad"
                    onCreateSideChat={onCreateSideChat}
                    parentMembers={groupMembers}
                    parentRoomKind="group"
                    runningRoomIds={[]}
                    tenantId={tenantId}
                  />
                  <LocationProbe />
                </>
              }
            />
          </Routes>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("Group Room Threads UI", () => {
  afterEach(() => {
    cleanup();
    resetLanguageForTest();
  });

  it("collapses the Group Thread tab strip with 0 active threads and shows + create when a thread is active", async () => {
    const onCreate = vi.fn();
    const { unmount } = renderGroupStrip({
      currentRoom: makeGroupRoom(),
      sideChats: [],
      onCreateSideChat: onCreate,
    });

    await waitFor(() => {
      expect(screen.queryByTestId("side-chat-strip")).not.toBeInTheDocument();
    });
    unmount();

    renderGroupStrip({
      currentRoom: makeGroupRoom(),
      sideChats: [
        makeGroupThread({ id: "room_group_sc_active", title: "Release prep" }),
      ],
      onCreateSideChat: onCreate,
    });

    const strip = await screen.findByTestId("side-chat-strip");
    expect(strip.dataset.parentRoomKind).toBe("group");
    expect(screen.getByTestId("side-chat-tab-main").textContent).toContain(
      "Release Squad",
    );
    fireEvent.click(screen.getByTestId("side-chat-strip-add"));
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it("keeps the restore action reachable with only archived group threads", async () => {
    renderGroupStrip({
      currentRoom: makeGroupRoom(),
      sideChats: [
        makeGroupThread({
          title: "Release prep",
          archived_at: "2026-12-06T02:00:00Z",
        }),
      ],
    });
    fireEvent.click(await screen.findByTestId("side-chat-archived-toggle"));
    expect(
      screen.getByRole("button", { name: "Restore Release prep" }),
    ).toBeVisible();
  });

  it("switches between Group main tab and Group Threads, and closes a thread tab", async () => {
    const thread1 = makeGroupThread({
      id: "room_group_sc_1",
      title: "New thread",
      unread_message_count: 2,
    });
    const thread2 = makeGroupThread({
      id: "room_group_sc_2",
      title: "Latency spike",
    });
    const onPatch = vi.fn(({ sideChatId }: { sideChatId: string }) => ({
      ...(sideChatId === thread1.id ? thread1 : thread2),
      archived_at: "2026-12-06T02:00:00Z",
    }));

    renderGroupStrip({
      currentRoom: makeGroupRoom({
        id: thread1.id,
        name: "New thread",
        side_chat_of_room_id: groupRoomId,
        side_chat_kind: "standard",
      }),
      sideChats: [thread1, thread2],
      onPatch,
    });

    const tab1 = await screen.findByTestId(`side-chat-tab-${thread1.id}`);
    expect(tab1.textContent).toContain("New thread");
    const tab2 = screen.getByTestId(`side-chat-tab-${thread2.id}`);
    expect(tab2.textContent).toContain("Latency spike");

    fireEvent.click(tab2);
    await waitFor(() => {
      expect(screen.getByTestId("current-path").textContent).toBe(
        `/t/${tenantId}/rooms/${thread2.id}/chat`,
      );
    });

    fireEvent.click(screen.getByTestId(`side-chat-tab-close-${thread1.id}`));
    await waitFor(() => {
      expect(onPatch).toHaveBeenCalledWith({
        sideChatId: thread1.id,
        body: { archived: true },
      });
    });
  });

  it("localizes default New thread title in zh-CN", async () => {
    await setLanguage("zh-CN");
    renderGroupStrip({
      currentRoom: makeGroupRoom(),
      sideChats: [
        makeGroupThread({ id: "room_group_sc_zh", title: "New thread" }),
      ],
    });

    const tab = await screen.findByTestId("side-chat-tab-room_group_sc_zh");
    expect(tab.textContent).toContain(zhCN.sideChat.newGroupThread);
  });

  it("renders Group Thread empty state with clickable @Agent and @everyone quick pills", () => {
    const onInsertMention = vi.fn();
    const onInsertEveryoneMention = vi.fn();

    render(
      <MessageTimelineEmptyState
        groupName="Release Squad"
        members={[alphaAgent, betaAgent]}
        mentionAgents={[alphaAgent, betaAgent]}
        onInsertEveryoneMention={onInsertEveryoneMention}
        onInsertMention={onInsertMention}
      />,
    );

    expect(screen.getByRole("heading", { name: "Release Squad" })).toBeTruthy();
    expect(
      screen.getByText(
        "Start a conversation with this group. Mention Agents with @Name or @everyone.",
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getByTestId(`empty-state-mention-${alphaAgent.id}`));
    expect(onInsertMention).toHaveBeenCalledWith(alphaAgent);

    fireEvent.click(screen.getByTestId("empty-state-mention-everyone"));
    expect(onInsertEveryoneMention).toHaveBeenCalledTimes(1);
  });
});
