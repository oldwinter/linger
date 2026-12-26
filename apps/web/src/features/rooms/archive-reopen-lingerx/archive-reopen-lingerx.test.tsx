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
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { clearLocalAuthenticatedStorage } from "@/features/auth/local-authenticated-state";
import { GlobalSearchDialog } from "@/features/search/global-search-dialog";
import { setGlobalSearchDebounceMsForTest } from "@/features/search/use-global-search-results";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubRoom,
  TeamHubRoomListItem,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { ArchivedRoomsSection } from "../archived-rooms-section";
import { clearLocalQueuedPromptsStorage } from "../room-drafts";
import { teamHubIdentityQueryKey } from "../room-queries";
import { SideChatStrip } from "../side-chat/side-chat-strip";
import { setArchivedSearchDebounceMsForTest } from "./archived-inline-search";
import {
  filterArchivedRoomsLocally,
  intersectArchivedMessageHits,
  safeSnippetAround,
  sliceSurrogateSafe,
} from "./archived-inline-search-model";
import {
  CLOSED_SIDE_CHAT_STORAGE_KEY,
  MAX_CLOSED_SIDE_CHATS_PER_ROOM,
  clearClosedSideChatStack,
  closedSideChatScopeKey,
  getClosedSideChatAuthEpoch,
  getClosedSideChatStack,
  popClosedSideChat,
  pushClosedSideChat,
  resetClosedSideChatStackHydrationForTest,
} from "./closed-side-chat-stack";
import {
  REOPEN_SIDE_CHAT_SHORTCUT_HINT,
  isReopenClosedSideChatShortcut,
  reopenNextClosedSideChat,
} from "./reopen-closed-side-chat-action";

const ACCOUNT_A = "acct-alpha";
const ACCOUNT_B = "acct-beta";
const TENANT_1 = "tenant-1";
const TENANT_2 = "tenant-2";
const PARENT_ROOM_1 = "room-parent-1";
const PARENT_ROOM_2 = "room-parent-2";

function makeArchivedRoom(
  overrides: Partial<TeamHubRoomListItem> & { id: string; name: string },
): TeamHubRoomListItem {
  return {
    archived_at: "2026-12-20T09:00:00Z",
    created_at: "2026-12-01T08:00:00Z",
    created_by: {
      display_name: "Alice",
      id: "actor-human-1",
      kind: "human",
      tenant_id: TENANT_1,
    },
    kind: "room",
    latest_room_seq: 1,
    read_through_room_seq: 1,
    tenant_id: TENANT_1,
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-20T09:00:00Z",
    ...overrides,
  };
}

function makeRoom(overrides: Partial<TeamHubRoom> = {}): TeamHubRoom {
  return {
    created_at: "2026-12-01T08:00:00Z",
    created_by: {
      display_name: "Alice",
      id: "actor-human-1",
      kind: "human",
      tenant_id: TENANT_1,
    },
    direct_peer: {
      display_name: "Helper",
      id: "actor-agent-1",
      kind: "agent",
      tenant_id: TENANT_1,
    },
    direct_peer_active: true,
    id: PARENT_ROOM_1,
    kind: "direct",
    name: "Main Chat",
    tenant_id: TENANT_1,
    updated_at: "2026-12-20T09:00:00Z",
    ...overrides,
  };
}

function makeSideChat(
  overrides: Partial<TeamHubSideChatSummary> & { id: string; title: string },
): TeamHubSideChatSummary {
  return {
    created_at: "2026-12-20T08:00:00Z",
    run_state: "idle",
    side_chat_kind: "standard",
    side_chat_of_room_id: PARENT_ROOM_1,
    tenant_id: TENANT_1,
    unread_message_count: 0,
    updated_at: "2026-12-20T09:00:00Z",
    ...overrides,
  };
}

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="current-location">
      {`${location.pathname}${location.search}`}
    </output>
  );
}

function installMemorySessionStorage() {
  const store = new Map<string, string>();
  defineGlobalProperty(window, "sessionStorage", {
    configurable: true,
    value: {
      clear: () => store.clear(),
      getItem: (key: string) => store.get(key) ?? null,
      key: (index: number) => [...store.keys()][index] ?? null,
      get length() {
        return store.size;
      },
      removeItem: (key: string) => store.delete(key),
      setItem: (key: string, value: string) => store.set(key, value),
    } satisfies Storage,
  });
  return store;
}

function setNavigatorOnline(online: boolean) {
  defineGlobalProperty(navigator, "onLine", {
    configurable: true,
    value: online,
  });
  window.dispatchEvent(new Event(online ? "online" : "offline"));
}

beforeEach(() => {
  setArchivedSearchDebounceMsForTest(10);
  setGlobalSearchDebounceMsForTest(0);
  installMemorySessionStorage();
  clearClosedSideChatStack();
  clearToasts();
  setNavigatorOnline(true);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  clearClosedSideChatStack();
  clearToasts();
  resetLanguageForTest();
  setNavigatorOnline(true);
});

describe("N2 Pillar 1: Archived Conversations Inline Content Search", () => {
  const archivedRooms: TeamHubRoomListItem[] = [
    makeArchivedRoom({
      id: "arch-launch",
      latest_message: {
        author: {
          display_name: "Alice",
          id: "actor-1",
          kind: "human",
          tenant_id: TENANT_1,
        },
        created_at: "2026-12-20T08:00:00Z",
        id: "msg-1",
        raw_message: "Final rollout checklist for regional deployment",
        room_seq: 1,
      },
      name: "Launch Retro",
    }),
    makeArchivedRoom({
      id: "arch-zh",
      name: "\u4ea7\u54c1\u9700\u6c42\u8bc4\u5ba1",
    }),
    makeArchivedRoom({
      direct_peer: {
        display_name: "Scout",
        id: "actor-scout",
        kind: "agent",
        tenant_id: TENANT_1,
      },
      direct_peer_archived: true,
      id: "arch-scout",
      kind: "direct",
      name: "Scout chat",
    }),
  ];

  it("filters locally by title, cached summary, and pinyin initials, and restores full list on clear without data-voice-risk=never", async () => {
    await setLanguage("en");
    render(
      <MemoryRouter>
        <ArchivedRoomsSection
          canRestore={() => true}
          onNavigate={vi.fn()}
          onRestore={vi.fn()}
          restoring={false}
          rooms={archivedRooms}
          tenantId={TENANT_1}
        />
      </MemoryRouter>,
    );

    // Expand Archived section (>= 2 rooms displays inline search automatically).
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    const input = screen.getByTestId("archived-inline-search-input");
    expect(input).toHaveAttribute(
      "aria-label",
      "Search archived conversations",
    );

    // Pinyin initials match CJK room title ("cpxq").
    fireEvent.change(input, { target: { value: "cpxq" } });
    expect(
      screen.getByRole("link", {
        name: "\u4ea7\u54c1\u9700\u6c42\u8bc4\u5ba1",
      }),
    ).toBeVisible();
    expect(screen.queryByRole("link", { name: "Launch Retro" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Scout" })).toBeNull();

    // Cached latest message summary match surfaces snippet.
    fireEvent.change(input, { target: { value: "rollout" } });
    expect(screen.getByRole("link", { name: "Launch Retro" })).toBeVisible();
    expect(
      screen.getByTestId("archived-search-snippet-arch-launch"),
    ).toHaveTextContent(/rollout/i);

    // Clear button MUST NOT carry data-voice-risk="never" and restores all rooms.
    const clearBtn = screen.getByTestId("archived-inline-search-clear");
    expect(clearBtn).not.toHaveAttribute("data-voice-risk");
    fireEvent.click(clearBtn);
    expect(input).toHaveValue("");
    expect(screen.getByRole("link", { name: "Launch Retro" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Scout" })).toBeVisible();
    expect(
      screen.getByRole("link", {
        name: "\u4ea7\u54c1\u9700\u6c42\u8bc4\u5ba1",
      }),
    ).toBeVisible();
  });

  it("allows toggling inline search from the section header when only 1 archived room exists", async () => {
    await setLanguage("zh-CN");
    render(
      <MemoryRouter>
        <ArchivedRoomsSection
          canRestore={() => true}
          onNavigate={vi.fn()}
          onRestore={vi.fn()}
          restoring={false}
          rooms={[archivedRooms[0]!]}
          tenantId={TENANT_1}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByTestId("archived-inline-search-input")).toBeNull();
    const toggleBtn = screen.getByTestId("archived-inline-search-toggle");
    expect(toggleBtn).not.toHaveAttribute("data-voice-risk");
    fireEvent.click(toggleBtn);
    const input = screen.getByTestId("archived-inline-search-input");
    expect(input).toBeVisible();
    expect(input).toHaveAttribute(
      "aria-label",
      "\u641c\u7d22\u5df2\u5f52\u6863\u5bf9\u8bdd",
    );
  });

  it("intersects backend message hits strictly to archived room IDs only and guards against stale responses with seq + AbortController", async () => {
    const runtime = createTestTeamHubRuntime();
    const pendingRequests: Array<{
      q: string;
      signal?: AbortSignal;
      resolve: (payload: { items: unknown[] }) => void;
    }> = [];

    runtime.client.api.GET = vi.fn(
      (
        path: string,
        init?: { params?: { query?: { q?: string } }; signal?: AbortSignal },
      ) => {
        if (path !== "/v0/tenants/{tenantId}/messages/search") {
          return Promise.resolve({ data: { items: [] } });
        }
        const q = init?.params?.query?.q ?? "";
        return new Promise((resolve) => {
          pendingRequests.push({
            q,
            resolve: (payload) => resolve({ data: payload }),
            signal: init?.signal,
          });
        });
      },
    ) as typeof runtime.client.api.GET;

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <ArchivedRoomsSection
            canRestore={() => true}
            onNavigate={vi.fn()}
            onRestore={vi.fn()}
            restoring={false}
            rooms={archivedRooms}
            tenantId={TENANT_1}
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    fireEvent.click(screen.getByRole("button", { expanded: false }));
    const input = screen.getByTestId("archived-inline-search-input");

    // 1 ASCII char stays below backend threshold (no remote call).
    fireEvent.change(input, { target: { value: "q" } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pendingRequests).toHaveLength(0);

    // Query 1: "budget" (triggers backend request #1).
    fireEvent.change(input, { target: { value: "budget" } });
    await waitFor(() => expect(pendingRequests).toHaveLength(1));
    const req1 = pendingRequests[0]!;
    expect(req1.q).toBe("budget");
    expect(req1.signal?.aborted).toBe(false);

    // Query 2 replaces Query 1 before Query 1 resolves -> Query 1 signal aborts!
    fireEvent.change(input, { target: { value: "invoice" } });
    expect(req1.signal?.aborted).toBe(true);
    await waitFor(() => expect(pendingRequests).toHaveLength(2));
    const req2 = pendingRequests[1]!;
    expect(req2.q).toBe("invoice");

    // Resolve Query 2 FIRST with BOTH an active unarchived room AND an archived room hit.
    await act(async () => {
      req2.resolve({
        items: [
          {
            message: {
              author: {
                display_name: "Bob",
                id: "actor-2",
                kind: "human",
                tenant_id: TENANT_1,
              },
              created_at: "2026-12-20T10:00:00Z",
              id: "msg-active",
              raw_message: "Active room invoice discussion",
              room_id: "active-unarchived-room",
            },
            room: {
              id: "active-unarchived-room",
              kind: "room",
              name: "Active Finance",
            },
          },
          {
            message: {
              author: {
                display_name: "Scout",
                id: "actor-scout",
                kind: "agent",
                tenant_id: TENANT_1,
              },
              created_at: "2026-12-19T10:00:00Z",
              id: "msg-arch",
              raw_message: "Archived Q4 invoice approved",
              room_id: "arch-scout",
            },
            room: {
              archived_at: "2026-12-20T09:00:00Z",
              id: "arch-scout",
              kind: "direct",
              name: "Scout chat",
            },
          },
        ],
      });
    });

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "Scout" })).toBeVisible();
    });
    // HARD FILTER RULE: active unarchived room NEVER appears!
    expect(screen.queryByRole("link", { name: "Active Finance" })).toBeNull();
    expect(
      screen.getByTestId("archived-search-snippet-arch-scout"),
    ).toHaveTextContent(/invoice approved/i);

    // Now resolve stale Query 1 AFTER Query 2 -> MUST NOT overwrite Query 2 results!
    await act(async () => {
      req1.resolve({
        items: [
          {
            message: {
              author: {
                display_name: "Alice",
                id: "actor-1",
                kind: "human",
                tenant_id: TENANT_1,
              },
              created_at: "2026-12-18T10:00:00Z",
              id: "msg-stale",
              raw_message: "Stale budget memo",
              room_id: "arch-launch",
            },
            room: {
              archived_at: "2026-12-20T09:00:00Z",
              id: "arch-launch",
              kind: "room",
              name: "Launch Retro",
            },
          },
        ],
      });
    });

    expect(screen.queryByRole("link", { name: "Launch Retro" })).toBeNull();
    expect(screen.getByRole("link", { name: "Scout" })).toBeVisible();
  });

  it("degrades smoothly when offline (reactive online/offline) or when backend search throws", async () => {
    const runtime = createTestTeamHubRuntime();
    const getSpy = vi.fn(() => Promise.reject(new Error("Search down")));
    runtime.client.api.GET = getSpy;

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <ArchivedRoomsSection
            canRestore={() => true}
            onNavigate={vi.fn()}
            onRestore={vi.fn()}
            restoring={false}
            rooms={archivedRooms}
            tenantId={TENANT_1}
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    fireEvent.click(screen.getByRole("button", { expanded: false }));
    const input = screen.getByTestId("archived-inline-search-input");

    // Offline: zero backend calls, local title filtering still works, calm notice shown.
    act(() => {
      setNavigatorOnline(false);
    });
    fireEvent.change(input, { target: { value: "Launch" } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(getSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "Launch Retro" })).toBeVisible();
    expect(
      screen.getByTestId("archived-inline-search-notice"),
    ).toHaveTextContent(/offline/i);

    // Back online with failing backend -> graceful fallback notice, local match preserved.
    act(() => {
      setNavigatorOnline(true);
    });
    await waitFor(() => expect(getSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(
        screen.getByTestId("archived-inline-search-notice"),
      ).toHaveTextContent(/unavailable/i);
    });
    expect(screen.getByRole("link", { name: "Launch Retro" })).toBeVisible();
  });
});

describe("N2 Pillar 2: Scoped Closed Side-Chat LIFO Stack Isolation & Security", () => {
  it("enforces strict 3-tuple (accountId, tenantId, parentRoomId) isolation, collision-free keys, cap of 10, deduplication, and logout wipe", () => {
    const scopeA1 = {
      accountId: ACCOUNT_A,
      parentRoomId: PARENT_ROOM_1,
      tenantId: TENANT_1,
    };
    const scopeA2 = {
      accountId: ACCOUNT_A,
      parentRoomId: PARENT_ROOM_2,
      tenantId: TENANT_1,
    };
    const scopeB1 = {
      accountId: ACCOUNT_B,
      parentRoomId: PARENT_ROOM_1,
      tenantId: TENANT_1,
    };
    const scopeAT2 = {
      accountId: ACCOUNT_A,
      parentRoomId: PARENT_ROOM_1,
      tenantId: TENANT_2,
    };

    // Delimiter collision immunity ("a:b" + "c" vs "a" + "b:c").
    const collisionLeft = closedSideChatScopeKey({
      accountId: "a:b",
      parentRoomId: "d",
      tenantId: "c",
    });
    const collisionRight = closedSideChatScopeKey({
      accountId: "a",
      parentRoomId: "d",
      tenantId: "b:c",
    });
    expect(collisionLeft).not.toBe(collisionRight);

    // Push 12 entries into scopeA1 -> capped at 10 in LIFO order.
    for (let i = 1; i <= 12; i += 1) {
      expect(
        pushClosedSideChat(scopeA1, {
          sideChatId: `sc-${i}`,
          title: `Side ${i}`,
        }),
      ).toBe(true);
    }
    const stackAfterCap = getClosedSideChatStack(scopeA1);
    expect(stackAfterCap).toHaveLength(MAX_CLOSED_SIDE_CHATS_PER_ROOM);
    expect(stackAfterCap[0]?.sideChatId).toBe("sc-12");
    expect(stackAfterCap[9]?.sideChatId).toBe("sc-3");

    // Re-closing sc-5 deduplicates and promotes it to top without exceeding 10.
    pushClosedSideChat(scopeA1, {
      sideChatId: "sc-5",
      title: "Side 5 Updated",
    });
    const deduped = getClosedSideChatStack(scopeA1);
    expect(deduped).toHaveLength(MAX_CLOSED_SIDE_CHATS_PER_ROOM);
    expect(deduped[0]?.sideChatId).toBe("sc-5");
    expect(deduped.filter((e) => e.sideChatId === "sc-5")).toHaveLength(1);

    // Complete isolation across account / tenant / parent room.
    expect(getClosedSideChatStack(scopeA2)).toEqual([]);
    expect(getClosedSideChatStack(scopeB1)).toEqual([]);
    expect(getClosedSideChatStack(scopeAT2)).toEqual([]);

    // Logout via clearLocalAuthenticatedStorage wipes BOTH sessionStorage and memory.
    expect(
      window.sessionStorage.getItem(CLOSED_SIDE_CHAT_STORAGE_KEY),
    ).not.toBeNull();
    clearLocalAuthenticatedStorage();
    expect(
      window.sessionStorage.getItem(CLOSED_SIDE_CHAT_STORAGE_KEY),
    ).toBeNull();
    expect(getClosedSideChatStack(scopeA1)).toEqual([]);

    // Logout via subscribeQueueAuth (`clearLocalQueuedPromptsStorage`) also wipes cleanly.
    pushClosedSideChat(scopeB1, { sideChatId: "sc-b1", title: "B1" });
    expect(getClosedSideChatStack(scopeB1)).toHaveLength(1);
    clearLocalQueuedPromptsStorage();
    expect(getClosedSideChatStack(scopeB1)).toEqual([]);
  });

  it("rejects prototype-pollution keys and degrades to in-memory fallback on SecurityError", () => {
    for (const bad of ["__proto__", "constructor", "prototype"]) {
      expect(
        pushClosedSideChat(
          { accountId: bad, parentRoomId: PARENT_ROOM_1, tenantId: TENANT_1 },
          { sideChatId: "sc-1", title: "Bad" },
        ),
      ).toBe(false);
      expect(
        pushClosedSideChat(
          { accountId: ACCOUNT_A, parentRoomId: bad, tenantId: TENANT_1 },
          { sideChatId: "sc-1", title: "Bad" },
        ),
      ).toBe(false);
      expect(
        pushClosedSideChat(
          { accountId: ACCOUNT_A, parentRoomId: PARENT_ROOM_1, tenantId: bad },
          { sideChatId: "sc-1", title: "Bad" },
        ),
      ).toBe(false);
      expect(
        pushClosedSideChat(
          {
            accountId: ACCOUNT_A,
            parentRoomId: PARENT_ROOM_1,
            tenantId: TENANT_1,
          },
          { sideChatId: bad, title: "Bad" },
        ),
      ).toBe(false);
    }

    // Tampered sessionStorage containing __proto__ is safely ignored.
    window.sessionStorage.setItem(
      CLOSED_SIDE_CHAT_STORAGE_KEY,
      JSON.stringify({
        entries: [
          [
            JSON.stringify(["__proto__", TENANT_1, PARENT_ROOM_1]),
            [{ closedAt: 1, sideChatId: "evil", title: "Evil" }],
          ],
          [
            JSON.stringify([ACCOUNT_A, TENANT_1, PARENT_ROOM_1]),
            [{ closedAt: 2, sideChatId: "safe-1", title: "Safe" }],
          ],
        ],
        version: 1,
      }),
    );
    resetClosedSideChatStackHydrationForTest();
    expect(
      getClosedSideChatStack({
        accountId: ACCOUNT_A,
        parentRoomId: PARENT_ROOM_1,
        tenantId: TENANT_1,
      }).map((e) => e.sideChatId),
    ).toEqual(["safe-1"]);

    // Blocked sessionStorage throwing SecurityError falls back seamlessly to memory.
    clearClosedSideChatStack();
    defineGlobalProperty(window, "sessionStorage", {
      configurable: true,
      get() {
        throw new DOMException("Storage blocked", "SecurityError");
      },
    });
    const scope = {
      accountId: ACCOUNT_A,
      parentRoomId: PARENT_ROOM_1,
      tenantId: TENANT_1,
    };
    expect(() =>
      pushClosedSideChat(scope, { sideChatId: "mem-a", title: "Mem A" }),
    ).not.toThrow();
    expect(() =>
      pushClosedSideChat(scope, { sideChatId: "mem-b", title: "Mem B" }),
    ).not.toThrow();
    expect(popClosedSideChat(scope)?.sideChatId).toBe("mem-b");
    expect(popClosedSideChat(scope)?.sideChatId).toBe("mem-a");
    expect(() => clearClosedSideChatStack()).not.toThrow();
  });
});

describe("N2 Pillar 2: LIFO Reopen Flow, Skip-Deleted Cascade, Overflow Menu, ⌘K & Conflict-Free Shortcut", () => {
  function renderSideChatHarness({
    currentRoom = makeRoom({
      id: "sc-a",
      name: "Side A",
      side_chat_of_room_id: PARENT_ROOM_1,
    }),
    initialSideChats = [
      makeSideChat({ id: "sc-a", title: "Side A" }),
      makeSideChat({ id: "sc-b", title: "Side B" }),
    ],
    onPatch,
    withCommandPalette = false,
  }: {
    currentRoom?: TeamHubRoom;
    initialSideChats?: TeamHubSideChatSummary[];
    onPatch?: (args: {
      sideChatId: string;
      archived?: boolean;
    }) => TeamHubSideChatSummary | Response;
    withCommandPalette?: boolean;
  } = {}) {
    let sideChats = [...initialSideChats];
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
      items: sideChats,
    }));
    if (withCommandPalette) {
      runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
        items: [],
      }));
      runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
        items: [],
      }));
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/messages/search",
        () => ({
          items: [],
          page: { has_more: false },
        }),
      );
      runtime.server.on("GET", "/v0/library/documents/search", () => ({
        items: [],
        page: { has_more: false },
      }));
    }
    runtime.server.on(
      "PATCH",
      "/v0/rooms/{roomId}/side-chats/{sideChatId}",
      ({ params, body }) => {
        const sideChatId = params.sideChatId!;
        const archived = (body as { archived?: boolean }).archived;
        if (onPatch) {
          const result = onPatch({ archived, sideChatId });
          if (result instanceof Response) {
            return result;
          }
          sideChats = sideChats.map((item) =>
            item.id === sideChatId ? result : item,
          );
          return result;
        }
        const existing =
          sideChats.find((item) => item.id === sideChatId) ??
          makeSideChat({ id: sideChatId, title: sideChatId });
        const updated: TeamHubSideChatSummary = {
          ...existing,
          archived_at: archived ? "2026-12-25T10:00:00Z" : undefined,
        };
        sideChats = sideChats.map((item) =>
          item.id === sideChatId ? updated : item,
        );
        return updated;
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(teamHubIdentityQueryKey, {
      account: { email: "alice@example.com", id: ACCOUNT_A },
    });

    const initialPath = `/t/${TENANT_1}/rooms/${currentRoom.id}/chat`;
    const rendered = render(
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
                      directRoomId={PARENT_ROOM_1}
                      mainChatLabel="Main Chat"
                      onCreateSideChat={vi.fn()}
                      runningRoomIds={[]}
                      tenantId={TENANT_1}
                    />
                    {withCommandPalette ? (
                      <GlobalSearchDialog
                        onClose={vi.fn()}
                        tenantId={TENANT_1}
                      />
                    ) : null}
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

    return { queryClient, runtime, ...rendered };
  }

  it("keeps a newer closure above an earlier reopen when its request fails", async () => {
    const scope = {
      accountId: ACCOUNT_A,
      parentRoomId: PARENT_ROOM_1,
      tenantId: TENANT_1,
    };
    const runtime = createTestTeamHubRuntime();
    let fail!: (error: Error) => void;
    runtime.client.api.PATCH = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    ) as typeof runtime.client.api.PATCH;
    pushClosedSideChat(scope, { sideChatId: "a", title: "A" });
    const result = reopenNextClosedSideChat({
      client: runtime.client,
      scope,
      queryClient: new QueryClient(),
    });
    pushClosedSideChat(scope, { sideChatId: "b", title: "B" });
    fail(new Error("Offline"));
    expect((await result).status).toBe("failed");
    expect(
      getClosedSideChatStack(scope).map((item) => item.sideChatId),
    ).toEqual(["b", "a"]);
  });

  it("blocks the reopen shortcut while a close request is running", async () => {
    const scope = {
      accountId: ACCOUNT_A,
      parentRoomId: PARENT_ROOM_1,
      tenantId: TENANT_1,
    };
    pushClosedSideChat(scope, { sideChatId: "c", title: "C" });
    const { runtime } = renderSideChatHarness();
    runtime.client.api.PATCH = vi.fn(
      () => new Promise(() => {}),
    ) as typeof runtime.client.api.PATCH;
    fireEvent.click(await screen.findByTestId("side-chat-tab-close-sc-a"));
    await waitFor(() =>
      expect(runtime.client.api.PATCH).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(screen.getByTestId("side-chat-tab-close-sc-b")).toBeDisabled(),
    );
    fireEvent.keyDown(window, {
      key: "T",
      code: "KeyT",
      altKey: true,
      shiftKey: true,
    });
    expect(runtime.client.api.PATCH).toHaveBeenCalledTimes(1);
  });
  it("closes A then B and restores B then A in exact LIFO order via overflow menu and Alt+Shift+T", async () => {
    const patchLog: Array<{ sideChatId: string; archived?: boolean }> = [];
    renderSideChatHarness({
      onPatch: ({ sideChatId, archived }) => {
        patchLog.push({ archived, sideChatId });
        return makeSideChat({
          archived_at: archived ? "2026-12-25T10:00:00Z" : undefined,
          id: sideChatId,
          title: sideChatId === "sc-a" ? "Side A" : "Side B",
        });
      },
    });

    // Close A first, then B.
    const closeA = await screen.findByTestId("side-chat-tab-close-sc-a");
    fireEvent.click(closeA);
    await waitFor(() =>
      expect(patchLog).toContainEqual({ archived: true, sideChatId: "sc-a" }),
    );

    const closeB = await screen.findByTestId("side-chat-tab-close-sc-b");
    fireEvent.click(closeB);
    await waitFor(() =>
      expect(patchLog).toContainEqual({ archived: true, sideChatId: "sc-b" }),
    );

    // Entry 1: Overflow menu shows "Reopen closed side chat" with Alt+Shift+T hint -> restores B first!
    const overflowTrigger = await screen.findByTestId(
      "side-chat-strip-overflow-trigger",
    );
    fireEvent.click(overflowTrigger);
    const reopenMenuItem = await screen.findByTestId(
      "side-chat-overflow-reopen",
    );
    expect(reopenMenuItem).toHaveTextContent("Reopen closed side chat");
    expect(reopenMenuItem).toHaveTextContent(REOPEN_SIDE_CHAT_SHORTCUT_HINT);
    expect(reopenMenuItem).toHaveAttribute("data-voice-risk", "confirm");
    fireEvent.click(reopenMenuItem);

    await waitFor(() =>
      expect(patchLog).toContainEqual({ archived: false, sideChatId: "sc-b" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("current-location")).toHaveTextContent(
        `/t/${TENANT_1}/rooms/sc-b/chat`,
      ),
    );

    // Entry 3: Alt+Shift+T restores A next!
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyT",
      key: "\u02c7",
      shiftKey: true,
    });
    await waitFor(() =>
      expect(patchLog).toContainEqual({ archived: false, sideChatId: "sc-a" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("current-location")).toHaveTextContent(
        `/t/${TENANT_1}/rooms/sc-a/chat`,
      ),
    );

    // Empty stack shows calm notice without throwing.
    clearToasts();
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyT",
      key: "T",
      shiftKey: true,
    });
    await waitFor(() => {
      expect(
        getToastsSnapshot().some((toast) =>
          /no recently closed side chats/i.test(toast.message),
        ),
      ).toBe(true);
    });
  });

  it("skips a deleted/404/403 top-of-stack side chat and cascades automatically to restore A", async () => {
    const scope = {
      accountId: ACCOUNT_A,
      parentRoomId: PARENT_ROOM_1,
      tenantId: TENANT_1,
    };
    pushClosedSideChat(scope, { sideChatId: "sc-a", title: "Side A" });
    pushClosedSideChat(scope, { sideChatId: "sc-b-403", title: "Forbidden B" });
    pushClosedSideChat(scope, { sideChatId: "sc-c-404", title: "Deleted C" });

    const attempted: string[] = [];
    renderSideChatHarness({
      initialSideChats: [
        makeSideChat({
          archived_at: "2026-12-25T10:00:00Z",
          id: "sc-a",
          title: "Side A",
        }),
      ],
      onPatch: ({ sideChatId }) => {
        attempted.push(sideChatId);
        if (sideChatId === "sc-c-404") {
          return teamHubErrorResponse(404, "ROOM_NOT_FOUND", "Not found");
        }
        if (sideChatId === "sc-b-403") {
          return teamHubErrorResponse(403, "FORBIDDEN", "Forbidden");
        }
        return makeSideChat({ id: sideChatId, title: "Side A" });
      },
    });

    await screen.findByTestId("side-chat-strip");
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyT",
      key: "T",
      shiftKey: true,
    });

    await waitFor(() => {
      expect(attempted).toEqual(["sc-c-404", "sc-b-403", "sc-a"]);
    });
    await waitFor(() =>
      expect(screen.getByTestId("current-location")).toHaveTextContent(
        `/t/${TENANT_1}/rooms/sc-a/chat`,
      ),
    );
    expect(getClosedSideChatStack(scope)).toEqual([]);
  });

  it("enforces HARD SHORTCUT RULE: never intercepts Cmd+Shift+T or Ctrl+Shift+T, suppresses Alt+Shift+T in inputs and modals, and guards double-press races", async () => {
    const scope = {
      accountId: ACCOUNT_A,
      parentRoomId: PARENT_ROOM_1,
      tenantId: TENANT_1,
    };
    pushClosedSideChat(scope, { sideChatId: "sc-a", title: "Side A" });
    pushClosedSideChat(scope, { sideChatId: "sc-b", title: "Side B" });

    let resolveFirstPatch!: (value: TeamHubSideChatSummary) => void;
    let patchCalls = 0;
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
      items: [
        makeSideChat({
          archived_at: "2026-12-25T10:00:00Z",
          id: "sc-a",
          title: "Side A",
        }),
        makeSideChat({
          archived_at: "2026-12-25T10:00:00Z",
          id: "sc-b",
          title: "Side B",
        }),
      ],
    }));
    runtime.client.api.PATCH = vi.fn(() => {
      patchCalls += 1;
      return new Promise((resolve) => {
        resolveFirstPatch = (sideChat) => resolve({ data: sideChat });
      });
    }) as typeof runtime.client.api.PATCH;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(teamHubIdentityQueryKey, {
      account: { email: "alice@example.com", id: ACCOUNT_A },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${TENANT_1}/rooms/${PARENT_ROOM_1}/chat`]}
          >
            <Routes>
              <Route
                element={
                  <>
                    <SideChatStrip
                      canCreate
                      creating={false}
                      currentRoom={makeRoom()}
                      directRoomId={PARENT_ROOM_1}
                      mainChatLabel="Main Chat"
                      onCreateSideChat={vi.fn()}
                      runningRoomIds={[]}
                      tenantId={TENANT_1}
                    />
                    <input data-testid="probe-input" />
                    <div
                      contentEditable
                      data-testid="probe-contenteditable"
                      suppressContentEditableWarning
                    />
                  </>
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("side-chat-strip");

    // Cmd+Shift+T MUST NEVER be intercepted or prevented.
    const cmdShiftT = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      code: "KeyT",
      key: "t",
      metaKey: true,
      shiftKey: true,
    });
    expect(isReopenClosedSideChatShortcut(cmdShiftT)).toBe(false);
    window.dispatchEvent(cmdShiftT);
    expect(cmdShiftT.defaultPrevented).toBe(false);
    expect(patchCalls).toBe(0);

    // Ctrl+Shift+T MUST NEVER be intercepted or prevented.
    const ctrlShiftT = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      code: "KeyT",
      ctrlKey: true,
      key: "t",
      shiftKey: true,
    });
    expect(isReopenClosedSideChatShortcut(ctrlShiftT)).toBe(false);
    window.dispatchEvent(ctrlShiftT);
    expect(ctrlShiftT.defaultPrevented).toBe(false);
    expect(patchCalls).toBe(0);

    // Suppressed while focused inside <input>.
    const probeInput = screen.getByTestId("probe-input");
    probeInput.focus();
    fireEvent.keyDown(probeInput, {
      altKey: true,
      code: "KeyT",
      key: "T",
      shiftKey: true,
    });
    expect(patchCalls).toBe(0);
    probeInput.blur();

    // Suppressed while a foreground modal [aria-modal="true"] is open.
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyT",
      key: "T",
      shiftKey: true,
    });
    expect(patchCalls).toBe(0);
    modal.remove();

    // Rapid double-press Alt+Shift+T only fires 1 request while in-flight.
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyT",
      key: "T",
      shiftKey: true,
    });
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyT",
      key: "T",
      shiftKey: true,
    });
    expect(patchCalls).toBe(1);

    await act(async () => {
      resolveFirstPatch(makeSideChat({ id: "sc-b", title: "Side B" }));
    });
  });

  it("registers Reopen closed side chat in ⌘K Command Palette with bilingual/pinyin keywords and executes reopen on select", async () => {
    const scope = {
      accountId: ACCOUNT_A,
      parentRoomId: PARENT_ROOM_1,
      tenantId: TENANT_1,
    };
    pushClosedSideChat(scope, { sideChatId: "sc-b", title: "Side B" });

    const patched: string[] = [];
    renderSideChatHarness({
      currentRoom: makeRoom(),
      initialSideChats: [
        makeSideChat({
          archived_at: "2026-12-25T10:00:00Z",
          id: "sc-b",
          title: "Side B",
        }),
      ],
      onPatch: ({ sideChatId }) => {
        patched.push(sideChatId);
        return makeSideChat({ id: sideChatId, title: "Side B" });
      },
      withCommandPalette: true,
    });

    const dialog = await screen.findByRole("dialog");
    const combobox = within(dialog).getByRole("combobox");

    // Search via pinyin keyword "fuduihua".
    fireEvent.change(combobox, { target: { value: "fuduihua" } });
    const option = await within(dialog).findByRole("option", {
      name: /Reopen closed side chat/i,
    });
    expect(option).toHaveTextContent(REOPEN_SIDE_CHAT_SHORTCUT_HINT);

    // Selecting it navigates with `?reopenSideChat=1`, consumed by SideChatStrip to restore Side B.
    fireEvent.click(option);
    await waitFor(() => expect(patched).toEqual(["sc-b"]));
    await waitFor(() =>
      expect(screen.getByTestId("current-location")).toHaveTextContent(
        `/t/${TENANT_1}/rooms/sc-b/chat`,
      ),
    );
  });
});

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("N2 Gate Rework Regressions: Credential Redaction, UTF-16 Safety, Cross-Tenant & AuthEpoch", () => {
  it("redacts secrets in both local summaries and backend snippets in O(n) and never splits non-BMP emoji surrogates", () => {
    const localRoom = makeArchivedRoom({
      id: "arch-sec-local",
      latest_message: {
        author: {
          display_name: "Alice",
          id: "actor-1",
          kind: "human",
          tenant_id: TENANT_1,
        },
        created_at: "2026-12-20T08:00:00Z",
        id: "msg-sec-1",
        raw_message:
          "Deploy note AWS_SECRET_ACCESS_KEY=superSecretValue12345 Authorization: Bearer sk-liveSecretToken99999",
        room_seq: 1,
      },
      name: "Ops Archive",
    });

    const localResult = filterArchivedRoomsLocally([localRoom], "deploy");
    expect(localResult.matchedRoomIds.has("arch-sec-local")).toBe(true);
    const localSnippet =
      localResult.snippetByRoomId.get("arch-sec-local") ?? "";
    expect(localSnippet).toContain("[redacted]");
    expect(localSnippet).not.toContain("superSecretValue12345");
    expect(localSnippet).not.toContain("sk-liveSecretToken99999");

    // Backend hit redaction across PAT URL, query/fragment secrets, AKIA, JWT, and PEM blocks.
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig1234567890";
    const backendSnippets = intersectArchivedMessageHits(
      [
        {
          message: {
            attachments: [],
            author: {
              display_name: "Bob",
              id: "actor-2",
              kind: "human",
              tenant_id: TENANT_1,
            },
            created_at: "2026-12-20T09:00:00Z",
            id: "msg-sec-2",
            message_kind: "conversation",
            raw_message: `Audit https://ghp_secretPat987654@github.com/org/repo?api_key=leakKey111#token=fragTok222 AKIAIOSFODNN7EXAMPLE ${jwt} -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ==\n-----END PRIVATE KEY-----`,
            room_id: "arch-sec-local",
            segments: [],
            tenant_id: TENANT_1,
          },
          room: {
            archived_at: "2026-12-20T09:00:00Z",
            id: "arch-sec-local",
            kind: "room",
            name: "Ops Archive",
          },
        },
      ],
      new Set(["arch-sec-local"]),
      "audit",
    );
    const backendSnippet = backendSnippets.get("arch-sec-local") ?? "";
    expect(backendSnippet).toContain("[redacted]");
    expect(backendSnippet).not.toContain("ghp_secretPat987654");
    expect(backendSnippet).not.toContain("leakKey111");
    expect(backendSnippet).not.toContain("fragTok222");
    expect(backendSnippet).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(backendSnippet).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(backendSnippet).not.toContain("MIIEvQIBADAN");

    // 50k-char adversarial payload completes cleanly in linear O(n) time.
    const huge = `${"a=".repeat(25_000)} token=secretTail99999`;
    const startedAt = performance.now();
    const hugeSnippet = safeSnippetAround(huge, "a=", 44, 12);
    expect(performance.now() - startedAt).toBeLessThan(250);
    expect(hugeSnippet).not.toContain("secretTail99999");

    // Non-BMP emoji surrogate boundary safety across every offset.
    const emojiChain = `${"\uD83D\uDE80\uD83C\uDF89\uD83E\uDDE0".repeat(8)} match ${"\uD83D\uDD25\uD83D\uDCA1".repeat(12)}`;
    for (let cut = 0; cut <= emojiChain.length; cut += 1) {
      const sliced = sliceSurrogateSafe(emojiChain, cut, cut + 13);
      expect(hasLoneSurrogate(sliced)).toBe(false);
      expect(sliced).not.toContain("\uFFFD");
    }
    const emojiSnippet = safeSnippetAround(emojiChain, "match", 11, 5);
    expect(hasLoneSurrogate(emojiSnippet)).toBe(false);
    expect(emojiSnippet).not.toContain("\uFFFD");
    expect(emojiSnippet).toContain("match");
  });

  it("resets archived search input on tenant switch and drops stale debounced Tenant A backend responses", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveTenantASearch!: (payload: { items: unknown[] }) => void;
    let searchCount = 0;

    runtime.client.api.GET = vi.fn((path: string) => {
      if (path !== "/v0/tenants/{tenantId}/messages/search") {
        return Promise.resolve({ data: { items: [] } });
      }
      searchCount += 1;
      return new Promise((resolve) => {
        resolveTenantASearch = (payload) => resolve({ data: payload });
      });
    }) as typeof runtime.client.api.GET;

    const tenantARooms = [
      makeArchivedRoom({ id: "arch-a1", name: "Alpha One" }),
      makeArchivedRoom({ id: "arch-a2", name: "Alpha Two" }),
    ];
    const tenantBRooms = [
      makeArchivedRoom({
        id: "arch-b1",
        name: "Beta One",
        tenant_id: TENANT_2,
      }),
      makeArchivedRoom({
        id: "arch-b2",
        name: "Beta Two",
        tenant_id: TENANT_2,
      }),
    ];

    const { rerender } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <ArchivedRoomsSection
            canRestore={() => true}
            onNavigate={vi.fn()}
            onRestore={vi.fn()}
            restoring={false}
            rooms={tenantARooms}
            tenantId={TENANT_1}
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    fireEvent.click(screen.getByRole("button", { expanded: false }));
    const inputA = screen.getByTestId("archived-inline-search-input");
    fireEvent.change(inputA, { target: { value: "invoice" } });
    await waitFor(() => expect(searchCount).toBe(1));

    // Switch to TENANT_2 while TENANT_1 request is still in flight.
    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter>
          <ArchivedRoomsSection
            canRestore={() => true}
            onNavigate={vi.fn()}
            onRestore={vi.fn()}
            restoring={false}
            rooms={tenantBRooms}
            tenantId={TENANT_2}
          />
        </MemoryRouter>
      </TeamHubRuntimeProvider>,
    );

    // Remounted cleanly by key={tenantId}: starts collapsed and input resets to "".
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    const inputB = screen.getByTestId("archived-inline-search-input");
    expect(inputB).toHaveValue("");
    expect(screen.getByRole("link", { name: "Beta One" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Beta Two" })).toBeVisible();

    // Resolving stale TENANT_1 response never leaks snippets or errors into TENANT_2.
    await act(async () => {
      resolveTenantASearch({
        items: [
          {
            message: {
              attachments: [],
              author: {
                display_name: "Alice",
                id: "actor-1",
                kind: "human",
                tenant_id: TENANT_1,
              },
              created_at: "2026-12-20T10:00:00Z",
              id: "msg-a-stale",
              message_kind: "conversation",
              raw_message: "Tenant A invoice leak",
              room_id: "arch-b1",
              segments: [],
              tenant_id: TENANT_1,
            },
            room: {
              archived_at: "2026-12-20T09:00:00Z",
              id: "arch-b1",
              kind: "room",
              name: "Beta One",
            },
          },
        ],
      });
    });

    expect(screen.queryByTestId("archived-search-snippet-arch-b1")).toBeNull();
    expect(screen.queryByTestId("archived-inline-search-notice")).toBeNull();
  });

  it("blocks in-flight logout stack resurrection via authEpoch on both reopen rollback and close onSuccess", async () => {
    const scope = {
      accountId: ACCOUNT_A,
      parentRoomId: PARENT_ROOM_1,
      tenantId: TENANT_1,
    };
    pushClosedSideChat(scope, { sideChatId: "sc-a", title: "Side A" });

    // (a) In-flight reopen transient failure + logout writes 0 entries back to stack/storage.
    const runtime = createTestTeamHubRuntime();
    let rejectPatch!: (err: Error) => void;
    runtime.client.api.PATCH = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          rejectPatch = reject;
        }),
    ) as typeof runtime.client.api.PATCH;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const epochBeforeLogout = getClosedSideChatAuthEpoch();
    const reopenPromise = reopenNextClosedSideChat({
      client: runtime.client,
      queryClient,
      scope,
      startEpoch: epochBeforeLogout,
    });

    // Logout occurs mid-flight.
    clearLocalAuthenticatedStorage();
    expect(getClosedSideChatAuthEpoch()).toBeGreaterThan(epochBeforeLogout);

    // Transient network error settles AFTER logout -> MUST NOT resurrect sc-a!
    rejectPatch(new Error("503 Service Unavailable"));
    const outcome = await reopenPromise;
    expect(outcome.status).toBe("stale");
    expect(getClosedSideChatStack(scope)).toEqual([]);
    expect(
      window.sessionStorage.getItem(CLOSED_SIDE_CHAT_STORAGE_KEY),
    ).toBeNull();

    // (b) In-flight close in SideChatStrip + logout writes 0 entries back on onSuccess.
    let resolveClose!: (sideChat: TeamHubSideChatSummary) => void;
    const closeRuntime = createTestTeamHubRuntime();
    closeRuntime.server.on("GET", "/v0/rooms/{roomId}/side-chats", () => ({
      items: [makeSideChat({ id: "sc-close-race", title: "Race Tab" })],
    }));
    closeRuntime.client.api.PATCH = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveClose = (sideChat) => resolve({ data: sideChat });
        }),
    ) as typeof closeRuntime.client.api.PATCH;
    const closeQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    closeQueryClient.setQueryData(teamHubIdentityQueryKey, {
      account: { email: "alice@example.com", id: ACCOUNT_A },
    });

    render(
      <QueryClientProvider client={closeQueryClient}>
        <TeamHubRuntimeProvider runtime={closeRuntime}>
          <MemoryRouter
            initialEntries={[`/t/${TENANT_1}/rooms/${PARENT_ROOM_1}/chat`]}
          >
            <Routes>
              <Route
                element={
                  <SideChatStrip
                    canCreate
                    creating={false}
                    currentRoom={makeRoom()}
                    directRoomId={PARENT_ROOM_1}
                    mainChatLabel="Main Chat"
                    onCreateSideChat={vi.fn()}
                    runningRoomIds={[]}
                    tenantId={TENANT_1}
                  />
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const closeBtn = await screen.findByTestId(
      "side-chat-tab-close-sc-close-race",
    );
    fireEvent.click(closeBtn);
    await waitFor(() =>
      expect(closeRuntime.client.api.PATCH).toHaveBeenCalledTimes(1),
    );

    // Logout mid-close, then server responds 200.
    clearLocalAuthenticatedStorage();
    await act(async () => {
      resolveClose(
        makeSideChat({
          archived_at: "2026-12-25T10:00:00Z",
          id: "sc-close-race",
          title: "Race Tab",
        }),
      );
    });

    expect(getClosedSideChatStack(scope)).toEqual([]);
    expect(
      window.sessionStorage.getItem(CLOSED_SIDE_CHAT_STORAGE_KEY),
    ).toBeNull();
  });

  it("prevents stale room hijack navigation when switching parent room mid-reopen while still releasing inFlightRef", async () => {
    const scopeRoom1 = {
      accountId: ACCOUNT_A,
      parentRoomId: PARENT_ROOM_1,
      tenantId: TENANT_1,
    };
    const scopeRoom2 = {
      accountId: ACCOUNT_A,
      parentRoomId: PARENT_ROOM_2,
      tenantId: TENANT_1,
    };
    pushClosedSideChat(scopeRoom1, { sideChatId: "sc-old-1", title: "Old 1" });
    pushClosedSideChat(scopeRoom2, { sideChatId: "sc-new-2", title: "New 2" });

    let resolveRoom1Reopen!: (sideChat: TeamHubSideChatSummary) => void;
    let patchIndex = 0;
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/rooms/{roomId}/side-chats", ({ params }) => ({
      items:
        params.roomId === PARENT_ROOM_1
          ? [
              makeSideChat({
                archived_at: "2026-12-25T10:00:00Z",
                id: "sc-old-1",
                side_chat_of_room_id: PARENT_ROOM_1,
                title: "Old 1",
              }),
            ]
          : [
              makeSideChat({
                archived_at: "2026-12-25T10:00:00Z",
                id: "sc-new-2",
                side_chat_of_room_id: PARENT_ROOM_2,
                title: "New 2",
              }),
            ],
    }));
    runtime.client.api.PATCH = vi.fn(() => {
      patchIndex += 1;
      if (patchIndex === 1) {
        return new Promise((resolve) => {
          resolveRoom1Reopen = (sideChat) => resolve({ data: sideChat });
        });
      }
      return Promise.resolve({
        data: makeSideChat({
          id: "sc-new-2",
          side_chat_of_room_id: PARENT_ROOM_2,
          title: "New 2",
        }),
      });
    }) as typeof runtime.client.api.PATCH;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(teamHubIdentityQueryKey, {
      account: { email: "alice@example.com", id: ACCOUNT_A },
    });

    const buildTree = (parentId: string) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={[`/t/${TENANT_1}/rooms/${PARENT_ROOM_1}/chat`]}
          >
            <Routes>
              <Route
                element={
                  <>
                    <SideChatStrip
                      canCreate
                      creating={false}
                      currentRoom={makeRoom({ id: parentId })}
                      directRoomId={parentId}
                      mainChatLabel={
                        parentId === PARENT_ROOM_1 ? "Main Chat" : "Second Room"
                      }
                      onCreateSideChat={vi.fn()}
                      runningRoomIds={[]}
                      tenantId={TENANT_1}
                    />
                    <LocationProbe />
                  </>
                }
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    const { rerender } = render(buildTree(PARENT_ROOM_1));
    await screen.findByTestId("side-chat-strip");

    // Trigger Alt+Shift+T in PARENT_ROOM_1.
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyT",
      key: "T",
      shiftKey: true,
    });
    expect(patchIndex).toBe(1);

    // User switches to PARENT_ROOM_2 on the same mounted strip BEFORE Room 1's PATCH resolves.
    rerender(buildTree(PARENT_ROOM_2));

    clearToasts();
    // Stale Room 1 reopen resolves -> MUST NOT navigate to sc-old-1 or toast!
    await act(async () => {
      resolveRoom1Reopen(
        makeSideChat({
          id: "sc-old-1",
          side_chat_of_room_id: PARENT_ROOM_1,
          title: "Old 1",
        }),
      );
    });

    expect(screen.getByTestId("current-location")).not.toHaveTextContent(
      "sc-old-1",
    );
    expect(getToastsSnapshot()).toEqual([]);

    // inFlightRef was cleanly released in finally: Alt+Shift+T in PARENT_ROOM_2 works!
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyT",
      key: "T",
      shiftKey: true,
    });
    await waitFor(() => expect(patchIndex).toBe(2));
    await waitFor(() =>
      expect(screen.getByTestId("current-location")).toHaveTextContent(
        `/t/${TENANT_1}/rooms/sc-new-2/chat`,
      ),
    );
  });
});
