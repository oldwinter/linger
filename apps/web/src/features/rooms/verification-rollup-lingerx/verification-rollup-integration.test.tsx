// @vitest-environment jsdom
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
import { useEffect } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubNeedsYouInbox,
  TeamHubRoom,
  TeamHubSideChatSummary,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { HandoffBriefPanel } from "../action-center/handoff-brief-panel";
import { useRoomMessageInteractions } from "../chat/use-room-message-interactions";
import { readRoomComposerDraft, writeRoomComposerDraft } from "../room-drafts";
import { roomMessagesQueryKey, teamHubIdentityQueryKey } from "../room-queries";
import { SideChatStrip } from "../side-chat/side-chat-strip";
import { readSourceJumpNonce } from "../source-jump";
import { VerificationRollupCard } from "./verification-rollup-card";
import {
  clearVerificationFollowUpState,
  consumePendingVerificationFollowUp,
  getPendingVerificationFollowUp,
  subscribePendingVerificationFollowUp,
} from "./verification-rollup-followup-store";
import { buildVerificationRollupProjection } from "./verification-rollup-model";
import { SideChatVerificationRollup } from "./verification-rollup-mounts";

const EMPTY_INBOX: TeamHubNeedsYouInbox = {
  counts: { needs_you: 0, snoozed: 0, waiting: 0 },
  decisions: [],
  generated_at: "2026-12-25T10:00:00Z",
  herdr_terminals: [],
  waiting_work_items: [],
};

function makeRoom(overrides: Partial<TeamHubRoom> = {}): TeamHubRoom {
  return {
    created_at: "2026-12-25T09:00:00Z",
    direct_peer_active: true,
    id: "room-main",
    kind: "direct",
    name: "Main chat",
    participation: "active",
    tenant_id: "tenant-1",
    updated_at: "2026-12-25T10:00:00Z",
    ...overrides,
  } as TeamHubRoom;
}

function makeSideChat(
  overrides: Partial<TeamHubSideChatSummary> & { id: string },
): TeamHubSideChatSummary {
  return {
    created_at: "2026-12-25T10:00:00Z",
    run_state: "idle",
    side_chat_kind: "standard",
    side_chat_of_room_id: "room-main",
    tenant_id: "tenant-1",
    title: "Side chat",
    unread_message_count: 0,
    updated_at: "2026-12-25T10:05:00Z",
    ...overrides,
  };
}

function makeMessage(
  overrides: Partial<TeamHubMessage> & { id: string; room_id: string },
): TeamHubMessage {
  const raw = overrides.raw_message ?? "Verified conclusion.";
  return {
    attachments: [],
    author: {
      display_name: "Helper Agent",
      id: "agent-helper",
      kind: "agent",
      tenant_id: overrides.tenant_id ?? "tenant-1",
    },
    created_at: "2026-12-25T10:05:00Z",
    message_kind: "conversation",
    raw_message: raw,
    segments: [{ content: raw, type: "text" }],
    tenant_id: "tenant-1",
    ...overrides,
  };
}

function LocationProbe({
  onLocation,
}: {
  readonly onLocation: (loc: {
    pathname: string;
    search: string;
    state: unknown;
  }) => void;
}) {
  const location = useLocation();
  useEffect(() => {
    onLocation({
      pathname: location.pathname,
      search: location.search,
      state: location.state,
    });
  }, [location.pathname, location.search, location.state, onLocation]);
  return null;
}

beforeEach(() => {
  window.localStorage.clear();
  clearVerificationFollowUpState();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  clearVerificationFollowUpState();
  vi.restoreAllMocks();
});

describe("VerificationRollupCard UI, a11y, scope reset, and degradation", () => {
  it("renders nothing for < 2 items and expands/collapses cleanly with unique aria-labels and zero data-voice-risk=never", () => {
    const onReturn = vi.fn();
    const oneItemProj = buildVerificationRollupProjection({
      accountId: "acc-1",
      roomId: "room-1",
      sideChats: [makeSideChat({ id: "sc-1", side_chat_of_room_id: "room-1" })],
      tenantId: "tenant-1",
    });

    const { rerender } = render(
      <VerificationRollupCard
        onReturnToSource={onReturn}
        projection={oneItemProj}
      />,
    );
    expect(screen.queryByTestId("verification-rollup-card")).toBeNull();

    const multiProj = buildVerificationRollupProjection({
      accountId: "acc-1",
      failedRooms: [
        {
          agent_actor_id: "a2",
          agent_display_name: "Latency Auditor",
          attempt_count: 1,
          event_ordinal: 1,
          failed_at: "2026-12-25T10:06:00Z",
          room_id: "sc-2",
          run_id: "run-2",
        },
      ],
      roomId: "room-1",
      sideChats: [
        makeSideChat({
          id: "sc-1",
          latest_message: {
            author: {
              display_name: "Auth Auditor",
              id: "a1",
              kind: "agent",
              tenant_id: "tenant-1",
            },
            created_at: "2026-12-25T10:05:00Z",
            id: "msg-1",
            raw_message: "Session boundaries passed all checks.",
            room_seq: 1,
          },
          side_chat_of_room_id: "room-1",
          title: "Auth Auditor",
        }),
        makeSideChat({
          id: "sc-2",
          latest_message: {
            author: {
              display_name: "Latency Auditor",
              id: "a2",
              kind: "agent",
              tenant_id: "tenant-1",
            },
            created_at: "2026-12-25T10:06:00Z",
            id: "msg-2",
            raw_message: "Bundle delta exceeded 405 kB threshold.",
            room_seq: 2,
          },
          side_chat_of_room_id: "room-1",
          title: "Latency Auditor",
        }),
      ],
      tenantId: "tenant-1",
    });

    rerender(
      <VerificationRollupCard
        onReturnToSource={onReturn}
        projection={multiProj}
      />,
    );

    const card = screen.getByTestId("verification-rollup-card");
    const toggle = screen.getByTestId("verification-rollup-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(
      screen.getByTestId("verification-rollup-count-consensus").textContent,
    ).toContain("1");
    expect(
      screen.getByTestId("verification-rollup-count-divergence").textContent,
    ).toContain("1");
    expect(
      screen.getByTestId("verification-rollup-count-gap").textContent,
    ).toContain("0");

    // Expand details.
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("verification-rollup-details")).toBeTruthy();

    const btnAuth = screen.getByTestId(
      "verification-rollup-followup-side-chat:sc-1",
    );
    const btnLatency = screen.getByTestId(
      "verification-rollup-followup-side-chat:sc-2",
    );
    expect(btnAuth.getAttribute("aria-label")).toBe(
      "Return to Auth Auditor conversation to follow up",
    );
    expect(btnLatency.getAttribute("aria-label")).toBe(
      "Return to Latency Auditor conversation to follow up",
    );
    expect(btnAuth.getAttribute("aria-label")).not.toBe(
      btnLatency.getAttribute("aria-label"),
    );

    // Zero inverted data-voice-risk="never" on any rollup control and zero animate-pulse.
    expect(card.querySelectorAll('[data-voice-risk="never"]')).toHaveLength(0);
    expect(card.innerHTML).not.toContain("animate-pulse");

    // Switching room/tenant/account resets expanded state cleanly.
    const nextRoomProj = buildVerificationRollupProjection({
      accountId: "acc-2",
      roomId: "room-2",
      sideChats: [
        makeSideChat({
          id: "sc-b1",
          side_chat_of_room_id: "room-2",
          tenant_id: "tenant-2",
          title: "Room 2 Check A",
        }),
        makeSideChat({
          id: "sc-b2",
          side_chat_of_room_id: "room-2",
          tenant_id: "tenant-2",
          title: "Room 2 Check B",
        }),
      ],
      tenantId: "tenant-2",
    });

    rerender(
      <VerificationRollupCard
        onReturnToSource={onReturn}
        projection={nextRoomProj}
      />,
    );
    expect(
      screen
        .getByTestId("verification-rollup-toggle")
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(screen.queryByTestId("verification-rollup-details")).toBeNull();
  });

  it("renders disabled follow-up controls with clear reasons for archived, read-only, offline, and empty-cache items", () => {
    const onReturn = vi.fn();
    const proj = buildVerificationRollupProjection({
      accountId: "acc-1",
      roomId: "room-1",
      sideChats: [
        makeSideChat({
          archived_at: "2026-12-25T10:08:00Z",
          id: "sc-arch",
          latest_message: {
            author: {
              display_name: "Archive Helper",
              id: "a1",
              kind: "agent",
              tenant_id: "tenant-1",
            },
            created_at: "2026-12-25T10:05:00Z",
            id: "msg-arch",
            raw_message: "Archived verification notes.",
            room_seq: 1,
          },
          side_chat_of_room_id: "room-1",
          title: "Archive Helper",
        }),
        makeSideChat({
          id: "sc-nocache",
          side_chat_of_room_id: "room-1",
          title: "Empty Cache Helper",
        }),
      ],
      tenantId: "tenant-1",
    });

    render(
      <VerificationRollupCard
        defaultExpanded
        onReturnToSource={onReturn}
        projection={proj}
      />,
    );

    const archBtn = screen.getByTestId(
      "verification-rollup-followup-side-chat:sc-arch",
    );
    expect(archBtn.hasAttribute("disabled")).toBe(true);
    expect(archBtn.getAttribute("aria-describedby")).toBeTruthy();
    expect(
      screen.getByTestId(
        "verification-rollup-disabled-reason-side-chat:sc-arch",
      ).textContent,
    ).toContain("Archived");

    const emptyBtn = screen.getByTestId(
      "verification-rollup-followup-side-chat:sc-nocache",
    );
    expect(emptyBtn.hasAttribute("disabled")).toBe(true);
    expect(
      screen.getByTestId(
        "verification-rollup-disabled-reason-side-chat:sc-nocache",
      ).textContent,
    ).toContain("No cached source message");

    fireEvent.click(archBtn);
    fireEvent.click(emptyBtn);
    expect(onReturn).not.toHaveBeenCalled();
  });
});

describe("SideChatStrip F13 integration: zero N+1 fetches and lossless return-to-source follow-up", () => {
  it("keeps follow-up read-only when the Direct Room peer is archived", () => {
    const client = new QueryClient();
    client.setQueryData(teamHubIdentityQueryKey, { account: { id: "acc-1" } });
    const sideChats = ["sc-a", "sc-b"].map((id) =>
      makeSideChat({
        id,
        latest_message: {
          ...makeMessage({ id: `msg-${id}`, room_id: id }),
          room_seq: 1,
        },
      }),
    );
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <SideChatVerificationRollup
            currentRoom={makeRoom({ direct_peer_archived: true })}
            defaultSideChatTitle="Side chat"
            directRoomId="room-main"
            runningRoomIds={[]}
            sideChats={sideChats}
            tenantId="tenant-1"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByTestId("verification-rollup-toggle"));
    const button = screen.getByTestId(
      "verification-rollup-followup-side-chat:sc-a",
    );
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/Read-only conversation/);
  });

  it("performs zero extra N+1 network fetches or POST calls, jumps with createSourceJumpState, and preserves existing draft text", async () => {
    const runtime = createTestTeamHubRuntime();
    const getSpy = vi.spyOn(runtime.client.api, "GET");
    const postSpy = vi.spyOn(runtime.client.api, "POST");

    const sideChats: TeamHubSideChatSummary[] = [
      makeSideChat({
        id: "sc-alpha",
        latest_message: {
          author: {
            display_name: "Alpha Verifier",
            id: "agent-a",
            kind: "agent",
            tenant_id: "tenant-1",
          },
          created_at: "2026-12-25T10:05:00Z",
          id: "msg-alpha-9",
          raw_message: "Schema check passed on all endpoints.",
          room_seq: 9,
        },
        title: "Alpha Verifier",
      }),
      makeSideChat({
        id: "sc-beta",
        latest_message: {
          author: {
            display_name: "Beta Verifier",
            id: "agent-b",
            kind: "agent",
            tenant_id: "tenant-1",
          },
          created_at: "2026-12-25T10:06:00Z",
          id: "msg-beta-4",
          raw_message: "Found stale cache invalidation edge case.",
          room_seq: 4,
        },
        title: "Beta Verifier",
      }),
    ];

    runtime.server.on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
      items: sideChats,
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/context-telemetry", () => ({
      items: [],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(teamHubIdentityQueryKey, {
      account: { id: "acc-1" },
      actors: [],
    });
    // Pre-populate cached messages for sc-beta (no fetch allowed).
    queryClient.setQueryData(roomMessagesQueryKey("tenant-1", "sc-beta"), {
      pageParams: [undefined],
      pages: [
        {
          items: [
            makeMessage({
              author: {
                display_name: "Alice",
                id: "human-1",
                kind: "human",
                tenant_id: "tenant-1",
              },
              id: "msg-beta-1",
              raw_message: "Check cache invalidation on room switch",
              room_id: "sc-beta",
            }),
            makeMessage({
              author: {
                display_name: "Beta Verifier",
                id: "agent-b",
                kind: "agent",
                tenant_id: "tenant-1",
              },
              id: "msg-beta-4",
              raw_message: "Found stale cache invalidation edge case.",
              room_id: "sc-beta",
            }),
          ],
        },
      ],
    });

    // Existing unsent draft in target side-chat room must remain 100% untouched.
    const targetScope = {
      accountId: "acc-1",
      roomId: "sc-beta",
      tenantId: "tenant-1",
    };
    writeRoomComposerDraft(targetScope, {
      body: "Keep my in-progress follow-up question intact!",
      documentContexts: [],
      documentReferences: [],
      mentions: [],
      skillReferences: [],
    });

    let latestLocation: {
      pathname: string;
      search: string;
      state: unknown;
    } = { pathname: "", search: "", state: null };

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-1/rooms/room-main/chat"]}>
            <LocationProbe
              onLocation={(loc) => {
                latestLocation = loc;
              }}
            />
            <SideChatStrip
              canCreate
              creating={false}
              currentRoom={makeRoom()}
              directRoomId="room-main"
              mainChatLabel="Main chat"
              onCreateSideChat={vi.fn()}
              runningRoomIds={[]}
              tenantId="tenant-1"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const toggle = await screen.findByTestId("verification-rollup-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    // Verify ZERO N+1 fetches to /messages and ZERO POST calls (no LLM calls!).
    const messageFetches = getSpy.mock.calls.filter((call) =>
      String((call as readonly unknown[])[0]).includes("/messages"),
    );
    expect(messageFetches).toHaveLength(0);
    expect(postSpy).not.toHaveBeenCalled();

    // Expand and click "Return to source & follow up" on Beta Verifier.
    fireEvent.click(toggle);
    const betaRow = screen.getByTestId(
      "verification-rollup-item-side-chat:sc-beta",
    );
    expect(within(betaRow).getByText(/Check cache invalidation/)).toBeTruthy();

    const followUpBtn = screen.getByTestId(
      "verification-rollup-followup-side-chat:sc-beta",
    );
    fireEvent.click(followUpBtn);

    await waitFor(() => {
      expect(latestLocation.pathname).toBe("/t/tenant-1/rooms/sc-beta/chat");
      expect(latestLocation.search).toBe("?message=msg-beta-4");
      expect(readSourceJumpNonce(latestLocation.state)).toBeGreaterThan(0);
    });

    // Existing draft text is 100% preserved and removable context chip is staged.
    const draftAfter = readRoomComposerDraft(targetScope);
    expect(draftAfter.body).toBe(
      "Keep my in-progress follow-up question intact!",
    );
    expect(draftAfter.contextMessages?.map((m) => m.id)).toEqual([
      "msg-beta-4",
    ]);

    // Zero send/POST calls fired across the entire flow.
    expect(postSpy).not.toHaveBeenCalled();

    // Also verify composer consumer syncs removable context chip without touching body.
    function ComposerConsumerHarness() {
      const interactions = useRoomMessageInteractions({
        accountId: "acc-1",
        canCompose: true,
        currentActorId: "human-1",
        mentionOptions: [],
        roomId: "sc-beta",
        tenantId: "tenant-1",
      });
      const pending = getPendingVerificationFollowUp(targetScope);
      if (pending) {
        const consumed = consumePendingVerificationFollowUp(
          targetScope,
          pending.id,
        );
        if (
          consumed &&
          !interactions.selectedContextMessages.some(
            (m) => m.id === consumed.message.id,
          )
        ) {
          interactions.holdReply(consumed.message);
        }
      }
      return (
        <div data-testid="chip-list">
          {interactions.selectedContextMessages.map((msg) => (
            <button
              data-testid={`remove-chip-${msg.id}`}
              key={msg.id}
              onClick={() => interactions.removeContext(msg.id)}
              type="button"
            >
              {msg.raw_message}
            </button>
          ))}
        </div>
      );
    }

    render(<ComposerConsumerHarness />);
    const chip = screen.getByTestId("remove-chip-msg-beta-4");
    expect(chip.textContent).toContain(
      "Found stale cache invalidation edge case.",
    );
    fireEvent.click(chip);
    expect(screen.queryByTestId("remove-chip-msg-beta-4")).toBeNull();
    // Removing the context chip still preserves existing draft text untouched!
    expect(readRoomComposerDraft(targetScope).body).toBe(
      "Keep my in-progress follow-up question intact!",
    );
    expect(readRoomComposerDraft(targetScope).contextMessages).toBeUndefined();

    // Confirm subscription cleanup works cleanly.
    const unsub = subscribePendingVerificationFollowUp(targetScope, vi.fn());
    unsub();
  });

  it("renders lazy verification rollup inside HandoffBriefPanel when >= 2 delegated tasks exist", async () => {
    const onOpenConversation = vi.fn();
    const workItems: TeamHubWorkItem[] = [
      {
        created_at: "2026-12-25T10:00:00Z",
        description: "All unit suites green.",
        id: "wi-1",
        origin_message_id: "msg-wi-1",
        origin_room_id: "room-a",
        resolution: "completed",
        state: "resolved",
        tenant_id: "tenant-1",
        title: "Verify API contract",
        updated_at: "2026-12-25T10:05:00Z",
      } as TeamHubWorkItem,
      {
        created_at: "2026-12-25T10:01:00Z",
        description: "Diff found unexpected schema drift.",
        id: "wi-2",
        origin_message_id: "msg-wi-2",
        origin_room_id: "room-b",
        resolution: "failed",
        state: "resolved",
        tenant_id: "tenant-1",
        title: "Verify DB migration",
        updated_at: "2026-12-25T10:06:00Z",
      } as TeamHubWorkItem,
    ];

    render(
      <HandoffBriefPanel
        failedRooms={[]}
        inbox={EMPTY_INBOX}
        onClose={vi.fn()}
        onOpenConversation={onOpenConversation}
        runningTasks={[]}
        tenantId="tenant-1"
        workItems={workItems}
      />,
    );

    const toggle = await screen.findByTestId("verification-rollup-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);

    const followUpBtn = screen.getByTestId(
      "verification-rollup-followup-work-item:wi-2",
    );
    fireEvent.click(followUpBtn);
    expect(onOpenConversation).toHaveBeenCalledWith("room-b");
  });

  it("keeps active sibling side-chats enabled when viewing an archived side-chat and reacts to window offline/online events", async () => {
    const runtime = createTestTeamHubRuntime();
    const sideChats: TeamHubSideChatSummary[] = [
      makeSideChat({
        archived_at: "2026-12-25T10:08:00Z",
        id: "sc-archived-current",
        latest_message: {
          author: {
            display_name: "Archived Bot",
            id: "agent-arch",
            kind: "agent",
            tenant_id: "tenant-1",
          },
          created_at: "2026-12-25T10:05:00Z",
          id: "msg-arch-1",
          raw_message: "Archived summary.",
          room_seq: 1,
        },
        title: "Archived Bot",
      }),
      makeSideChat({
        id: "sc-active-sibling",
        latest_message: {
          author: {
            display_name: "Active Sibling Bot",
            id: "agent-sib",
            kind: "agent",
            tenant_id: "tenant-1",
          },
          created_at: "2026-12-25T10:07:00Z",
          id: "msg-sib-2",
          raw_message: "Active sibling summary ready for follow-up.",
          room_seq: 2,
        },
        title: "Active Sibling Bot",
      }),
    ];

    runtime.server.on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
      items: sideChats,
    }));
    runtime.server.on("GET", "/v0/rooms/{roomId}/context-telemetry", () => ({
      items: [],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(teamHubIdentityQueryKey, {
      account: { id: "acc-1" },
      actors: [],
    });

    const onLineSpy = vi.spyOn(window.navigator, "onLine", "get");
    onLineSpy.mockReturnValue(true);

    // Viewing the archived side-chat (`side_chat_of_room_id` set AND `archived_at` set).
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-1/rooms/sc-archived-current/chat"]}
          >
            <SideChatStrip
              canCreate
              creating={false}
              currentRoom={makeRoom({
                archived_at: "2026-12-25T10:08:00Z",
                id: "sc-archived-current",
                side_chat_of_room_id: "room-main",
              })}
              directRoomId="room-main"
              mainChatLabel="Main chat"
              onCreateSideChat={vi.fn()}
              runningRoomIds={[]}
              tenantId="tenant-1"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const toggle = await screen.findByTestId("verification-rollup-toggle");
    fireEvent.click(toggle);

    const archivedBtn = screen.getByTestId(
      "verification-rollup-followup-side-chat:sc-archived-current",
    );
    const activeSiblingBtn = screen.getByTestId(
      "verification-rollup-followup-side-chat:sc-active-sibling",
    );
    expect(archivedBtn.hasAttribute("disabled")).toBe(true);
    expect(activeSiblingBtn.hasAttribute("disabled")).toBe(false);

    // Reactive offline transition disables active sibling cleanly.
    onLineSpy.mockReturnValue(false);
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(
      screen
        .getByTestId("verification-rollup-followup-side-chat:sc-active-sibling")
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(
      screen.getByTestId(
        "verification-rollup-disabled-reason-side-chat:sc-active-sibling",
      ).textContent,
    ).toContain("Offline");

    // Reactive online recovery re-enables active sibling while keeping archived disabled.
    onLineSpy.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(
      screen
        .getByTestId("verification-rollup-followup-side-chat:sc-active-sibling")
        .hasAttribute("disabled"),
    ).toBe(false);
    expect(
      screen
        .getByTestId(
          "verification-rollup-followup-side-chat:sc-archived-current",
        )
        .hasAttribute("disabled"),
    ).toBe(true);
  });

  it("closes HandoffBriefPanel and stages account-scoped follow-up via QueryClientContext on Router jump", async () => {
    const onClose = vi.fn();
    const onOpenConversation = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(teamHubIdentityQueryKey, {
      account: { id: "acc-handoff-1" },
      actors: [],
    });

    const workItems: TeamHubWorkItem[] = [
      {
        created_at: "2026-12-25T10:00:00Z",
        description: "Contract check green.",
        id: "wi-h1",
        origin_message_id: "msg-h1",
        origin_room_id: "room-h1",
        resolution: "completed",
        state: "resolved",
        tenant_id: "tenant-1",
        title: "Verify contract",
        updated_at: "2026-12-25T10:05:00Z",
      } as TeamHubWorkItem,
      {
        created_at: "2026-12-25T10:01:00Z",
        description: "Schema check failed with drift.",
        id: "wi-h2",
        origin_message_id: "msg-h2",
        origin_room_id: "room-h2",
        work_room_id: "room-assignee",
        resolution: "failed",
        state: "resolved",
        tenant_id: "tenant-1",
        title: "Verify schema",
        updated_at: "2026-12-25T10:06:00Z",
      } as TeamHubWorkItem,
    ];

    let latestLocation = { pathname: "", search: "", state: null as unknown };

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/t/tenant-1/rooms/room-main/chat"]}>
          <LocationProbe
            onLocation={(loc) => {
              latestLocation = loc;
            }}
          />
          <HandoffBriefPanel
            failedRooms={[]}
            inbox={EMPTY_INBOX}
            onClose={onClose}
            onOpenConversation={onOpenConversation}
            runningTasks={[]}
            tenantId="tenant-1"
            workItems={workItems}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const toggle = await screen.findByTestId("verification-rollup-toggle");
    fireEvent.click(toggle);
    fireEvent.click(
      screen.getByTestId("verification-rollup-followup-work-item:wi-h2"),
    );

    await waitFor(() => {
      expect(latestLocation.pathname).toBe("/t/tenant-1/rooms/room-h2/chat");
      expect(latestLocation.search).toBe("?message=msg-h2");
      expect(readSourceJumpNonce(latestLocation.state)).toBeGreaterThan(0);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(
      readRoomComposerDraft({
        accountId: "acc-handoff-1",
        roomId: "room-assignee",
        tenantId: "tenant-1",
      }).contextMessages,
    ).toBeUndefined();

    // Follow-up staged under real accountId from QueryClientContext, never leaking to another account.
    expect(
      getPendingVerificationFollowUp({
        accountId: "acc-handoff-1",
        roomId: "room-h2",
        tenantId: "tenant-1",
      })?.message.id,
    ).toBe("msg-h2");
    expect(
      getPendingVerificationFollowUp({
        accountId: "acc-other",
        roomId: "room-h2",
        tenantId: "tenant-1",
      }),
    ).toBeNull();
  });
});
