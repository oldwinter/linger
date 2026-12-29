// @vitest-environment jsdom
import { type InfiniteData, QueryClient } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubMessage,
  TeamHubMessagePage,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import {
  anotherMeArrival,
  isEligibleAnotherMeBackfillMessage,
  MAX_VISIBLE_ANOTHER_ME_ARRIVALS,
  mergeAnotherMeArrivalList,
  mergeAnotherMeArrivals,
  nextArrivalAnnouncementState,
  useAnotherMeArrival,
  type AnotherMeArrival,
  type AnotherMeArrivalInput,
} from "./another-me-arrived";
import { writeQuietUntil } from "./another-me-quiet";
import { roomMessagesQueryKey, tenantRoomsQueryKey } from "./bootstrap-queries";
import {
  createTeamHubEventSignalBatcher,
  EVENT_SIGNAL_BATCH_WINDOW_MS,
} from "./event-sync";

const latest = {
  authorId: "actor-me",
  authorName: "Another Me",
  id: "message-2",
  raw: "I finished the notes.",
};

function input(
  extra: Partial<AnotherMeArrivalInput> = {},
): AnotherMeArrivalInput {
  return {
    agentActorId: "actor-me",
    held: false,
    here: false,
    latest,
    seenId: "message-1",
    ...extra,
  };
}

function makeRoomMessage(
  id: string,
  rawMessage: string,
  roomSeq: number,
  overrides: Partial<TeamHubMessage> = {},
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Another Me",
      handle: "another-me",
      id: "actor-me",
      kind: "agent",
      tenant_id: "tenant-1",
    },
    created_at: `2026-11-15T10:00:0${Math.min(9, roomSeq)}Z`,
    id,
    message_kind: "conversation",
    raw_message: rawMessage,
    room_id: "room-me",
    room_seq: roomSeq,
    segments: [{ content: rawMessage, type: "text" }],
    tenant_id: "tenant-1",
    ...overrides,
  } as TeamHubMessage;
}

function makeRooms(
  messageId: string,
  rawMessage: string,
  options: {
    readonly authorId?: string;
    readonly latestRoomSeq?: number;
    readonly readThroughRoomSeq?: number;
    readonly roomId?: string;
    readonly tenantId?: string;
    readonly unreadCount?: number;
  } = {},
): TeamHubRoomListItem[] {
  const {
    authorId = "actor-me",
    latestRoomSeq = 1,
    readThroughRoomSeq = 0,
    roomId = "room-me",
    tenantId = "tenant-1",
    unreadCount = 1,
  } = options;
  return [
    {
      id: roomId,
      kind: "direct",
      latest_message: {
        author: {
          display_name: "Another Me",
          handle: "another-me",
          id: authorId,
          kind: "agent",
          tenant_id: tenantId,
        },
        created_at: "2026-11-15T10:00:00Z",
        id: messageId,
        raw_message: rawMessage,
        room_seq: latestRoomSeq,
      },
      latest_room_seq: latestRoomSeq,
      name: "Another Me",
      read_through_room_seq: readThroughRoomSeq,
      tenant_id: tenantId,
      unread_mention_count: 0,
      unread_message_count: unreadCount,
      updated_at: "2026-11-15T10:00:00Z",
      created_at: "2026-11-15T09:00:00Z",
      created_by: {
        display_name: "Owner",
        handle: "owner",
        id: "actor-owner",
        kind: "human",
        tenant_id: tenantId,
      },
    } as TeamHubRoomListItem,
  ];
}

function createBackfillClient(
  handler: (params: {
    readonly limit?: number;
    readonly roomId: string;
    readonly signal?: AbortSignal;
  }) => Promise<{
    data?: { items: TeamHubMessage[]; page: { has_more: boolean } };
  }>,
) {
  const getMock = vi.fn(
    (
      _path: string,
      options?: {
        params?: { path?: { roomId?: string }; query?: { limit?: number } };
        signal?: AbortSignal;
      },
    ) =>
      handler({
        limit: options?.params?.query?.limit,
        roomId: options?.params?.path?.roomId ?? "",
        signal: options?.signal,
      }),
  );
  return {
    client: {
      api: {
        GET: getMock,
      },
    } as unknown as Pick<TeamHubClient, "api">,
    getMock,
  };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("anotherMeArrival", () => {
  it("brings a new message from Another Me when the person is elsewhere", () => {
    expect(anotherMeArrival(input())).toEqual({
      actorId: "actor-me",
      messageId: "message-2",
      name: "Another Me",
      text: "I finished the notes.",
    });
  });

  it("stays quiet on the first reading, in their chat, while held, or after it was dismissed", () => {
    expect(anotherMeArrival(input({ seenId: undefined }))).toBeUndefined();
    expect(anotherMeArrival(input({ here: true }))).toBeUndefined();
    expect(anotherMeArrival(input({ held: true }))).toBeUndefined();
    expect(
      anotherMeArrival(input({ dismissedId: "message-2" })),
    ).toBeUndefined();
    expect(
      anotherMeArrival(
        input({ latest: { ...latest, authorId: "actor-jenny" } }),
      ),
    ).toBeUndefined();
  });
});

describe("isEligibleAnotherMeBackfillMessage", () => {
  const scope = {
    agentActorId: "actor-me",
    roomId: "room-me",
    tenantId: "tenant-1",
  };

  it("matches collaboration.sql visibility criteria and rejects internal or out-of-scope messages", () => {
    expect(
      isEligibleAnotherMeBackfillMessage(
        makeRoomMessage("m2", "Visible reply", 2),
        scope,
      ),
    ).toBe(true);

    // Non-conversation internal kinds must never surface.
    expect(
      isEligibleAnotherMeBackfillMessage(
        makeRoomMessage("m-rt", "Internal runtime log", 3, {
          message_kind: "agent_runtime" as TeamHubMessage["message_kind"],
        }),
        scope,
      ),
    ).toBe(false);
    expect(
      isEligibleAnotherMeBackfillMessage(
        makeRoomMessage("m-term", "Terminal notice", 4, {
          message_kind:
            "task_terminal_notice" as TeamHubMessage["message_kind"],
        }),
        scope,
      ),
    ).toBe(false);
    expect(
      isEligibleAnotherMeBackfillMessage(
        makeRoomMessage("m-notice", "Room notice", 5, {
          message_kind: "room_notice" as TeamHubMessage["message_kind"],
        }),
        scope,
      ),
    ).toBe(false);

    // Messages bound to a card context must never surface (`card_context_message_id IS NULL`).
    expect(
      isEligibleAnotherMeBackfillMessage(
        makeRoomMessage("m-card", "Card context reply", 6, {
          card_context_message_id: "card-1",
        }),
        scope,
      ),
    ).toBe(false);

    // Wrong tenant, room, or author must never surface.
    expect(
      isEligibleAnotherMeBackfillMessage(
        makeRoomMessage("m-other-tenant", "Other tenant", 7, {
          tenant_id: "tenant-2",
        }),
        scope,
      ),
    ).toBe(false);
    expect(
      isEligibleAnotherMeBackfillMessage(
        makeRoomMessage("m-other-room", "Other room", 8, {
          room_id: "room-other",
        }),
        scope,
      ),
    ).toBe(false);
    expect(
      isEligibleAnotherMeBackfillMessage(
        makeRoomMessage("m-human", "Human reply", 9, {
          author: {
            display_name: "Owner",
            id: "actor-owner",
            kind: "human",
            tenant_id: "tenant-1",
          },
        }),
        scope,
      ),
    ).toBe(false);
  });
});

describe("mergeAnotherMeArrivals & mergeAnotherMeArrivalList", () => {
  const item = (
    id: string,
    text = `Message ${id}`,
    roomSeq?: number,
  ): AnotherMeArrival => ({
    actorId: "actor-me",
    messageId: id,
    name: "Another Me",
    ...(roomSeq !== undefined ? { roomSeq } : {}),
    text,
  });

  it("prepends consecutive arrivals newest-first, deduplicates, and caps the visible stack", () => {
    let list: readonly AnotherMeArrival[] = [];
    list = mergeAnotherMeArrivals(list, item("m1"));
    list = mergeAnotherMeArrivals(list, item("m2"));
    list = mergeAnotherMeArrivals(list, item("m3"));
    expect(list.map((entry) => entry.messageId)).toEqual(["m3", "m2", "m1"]);

    // Unchanged duplicate keeps referential identity.
    expect(mergeAnotherMeArrivals(list, item("m2"))).toBe(list);

    // 4th arrival drops the oldest so stack stays bounded.
    const capped = mergeAnotherMeArrivals(list, item("m4"));
    expect(capped).toHaveLength(MAX_VISIBLE_ANOTHER_ME_ARRIVALS);
    expect(capped.map((entry) => entry.messageId)).toEqual(["m4", "m3", "m2"]);
  });

  it("orders deterministically by roomSeq descending across out-of-order and duplicate inputs", () => {
    const existing = [item("m4", "Fourth", 4), item("m1", "First", 1)];
    const merged = mergeAnotherMeArrivalList(existing, [
      item("m3", "Third", 3),
      item("m2", "Second", 2),
      item("m3", "Third", 3),
      item("m4", "Fourth", 4),
    ]);
    expect(merged.map((entry) => entry.messageId)).toEqual(["m4", "m3", "m2"]);
  });
});

describe("nextArrivalAnnouncementState", () => {
  const empty = {
    lastAnnouncedId: null,
    repeatToggle: false,
    seenIds: [],
    text: "",
  };
  const arrival = (id: string, text: string): AnotherMeArrival => ({
    actorId: "actor-me",
    messageId: id,
    name: "Another Me",
    text,
  });

  it("announces newly arrived messageIds, re-announces identical text for new messageIds, and never re-announces older cards on dismiss", () => {
    const s1 = nextArrivalAnnouncementState(empty, [arrival("m1", "Done.")]);
    expect(s1.text).toBe("Another Me: Done.");

    // New messageId with identical text toggles invisible trailing marker so
    // assistive technology emits a new announcement.
    const s2 = nextArrivalAnnouncementState(s1, [
      arrival("m2", "Done."),
      arrival("m1", "Done."),
    ]);
    expect(s2.text).not.toBe(s1.text);
    expect(s2.text.replace(/\u200B/g, "")).toBe("Another Me: Done.");

    // A third identical-text arrival mutates back cleanly.
    const s3 = nextArrivalAnnouncementState(s2, [
      arrival("m3", "Done."),
      arrival("m2", "Done."),
      arrival("m1", "Done."),
    ]);
    expect(s3.text).toBe("Another Me: Done.");
    expect(s3.text).not.toBe(s2.text);

    // Dismissing top card m3 exposes older m2; announcement must NOT mutate to
    // falsely re-announce m2.
    const afterDismissTop = nextArrivalAnnouncementState(s3, [
      arrival("m2", "Done."),
      arrival("m1", "Done."),
    ]);
    expect(afterDismissTop).toBe(s3);

    // Dismissing all clears the live region.
    const afterClear = nextArrivalAnnouncementState(afterDismissTop, []);
    expect(afterClear.text).toBe("");
  });
});

describe("useAnotherMeArrival", () => {
  it("stacks consecutive arrivals without losing earlier ones, supports per-item dismiss and dismissAll, and clears when opening the room", () => {
    const { rerender, result } = renderHook(
      ({
        accountId = "account-a",
        activeRoomId,
        rooms,
      }: {
        accountId?: string;
        activeRoomId?: string;
        rooms: TeamHubRoomListItem[];
      }) =>
        useAnotherMeArrival({
          accountId,
          activeRoomId,
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          rooms,
          tenantId: "tenant-1",
        }),
      {
        initialProps: {
          accountId: "account-a",
          activeRoomId: "room-other",
          rooms: makeRooms("m0", "Baseline message", { latestRoomSeq: 1 }),
        },
      },
    );

    // Baseline reading stays quiet.
    expect(result.current.arrivals).toEqual([]);
    expect(result.current.arrival).toBeUndefined();

    // First consecutive arrival.
    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m1", "First arrival", { latestRoomSeq: 2 }),
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m1"]);

    // Second consecutive arrival stacks on top of first.
    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m2", "Second arrival", { latestRoomSeq: 3 }),
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
      "m2",
      "m1",
    ]);

    // Dismissing only m2 keeps m1 visible and does not resurrect m2 or re-announce m1.
    const announcementBeforeDismiss = result.current.announcement;
    act(() => {
      result.current.dismiss("m2");
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m1"]);
    expect(result.current.announcement).toBe(announcementBeforeDismiss);

    // Third arrival stacks above m1.
    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m3", "Third arrival", { latestRoomSeq: 4 }),
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
      "m3",
      "m1",
    ]);

    // Entering Another Me's room clears arrivals and updates read watermark.
    rerender({
      accountId: "account-a",
      activeRoomId: "room-me",
      rooms: makeRooms("m3", "Third arrival", { latestRoomSeq: 4 }),
    });
    expect(result.current.arrivals).toEqual([]);

    // Leaving Another Me's room again does not replay m3.
    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m3", "Third arrival", { latestRoomSeq: 4 }),
    });
    expect(result.current.arrivals).toEqual([]);

    // New arrival m4 & m5 can be cleared together via dismissAll (used in bottom banner mode).
    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m4", "Fourth arrival", { latestRoomSeq: 5 }),
    });
    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m5", "Fifth arrival", { latestRoomSeq: 6 }),
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
      "m5",
      "m4",
    ]);

    act(() => {
      result.current.dismissAll();
    });
    expect(result.current.arrivals).toEqual([]);
  });

  it("uses a consistent read watermark across Quiet Hold so held messages never replay when unheld", () => {
    const { rerender, result } = renderHook(
      ({ rooms }: { rooms: TeamHubRoomListItem[] }) =>
        useAnotherMeArrival({
          accountId: "account-quiet",
          activeRoomId: "room-other",
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          rooms,
          tenantId: "tenant-1",
        }),
      {
        initialProps: {
          rooms: makeRooms("m0", "Baseline", { latestRoomSeq: 1 }),
        },
      },
    );

    rerender({ rooms: makeRooms("m1", "New alert", { latestRoomSeq: 2 }) });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m1"]);

    // Enable Quiet Hold -> clears active notice and advances watermark.
    act(() => {
      writeQuietUntil("account-quiet", Date.now() + 60_000);
    });
    expect(result.current.arrivals).toEqual([]);

    // Messages arriving during Quiet Hold stay silent and advance the watermark.
    rerender({ rooms: makeRooms("m2", "Held alert 1", { latestRoomSeq: 3 }) });
    rerender({ rooms: makeRooms("m3", "Held alert 2", { latestRoomSeq: 4 }) });
    expect(result.current.arrivals).toEqual([]);

    // Ending Quiet Hold must NOT replay m1, m2, or m3.
    act(() => {
      writeQuietUntil("account-quiet", undefined);
    });
    expect(result.current.arrivals).toEqual([]);

    // Brand-new message arriving AFTER Quiet Hold ends surfaces normally.
    rerender({ rooms: makeRooms("m4", "After hold", { latestRoomSeq: 5 }) });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m4"]);
  });

  it("captures unflushed room-cache watermark on leaving Another Me's room so delayed room-list refreshes never replay", () => {
    const queryClient = new QueryClient();
    const { rerender, result } = renderHook(
      ({
        activeRoomId,
        rooms,
      }: {
        activeRoomId: string;
        rooms: TeamHubRoomListItem[];
      }) =>
        useAnotherMeArrival({
          accountId: "account-unflushed",
          activeRoomId,
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          queryClient,
          rooms,
          tenantId: "tenant-1",
        }),
      {
        initialProps: {
          activeRoomId: "room-me",
          rooms: makeRooms("m1", "Seen before", { latestRoomSeq: 1 }),
        },
      },
    );

    // While user is inside Another Me's room, m2 arrives in the room timeline
    // cache before the 60ms room-list refresh has flushed.
    const cachedTimeline: InfiniteData<TeamHubMessagePage, string | undefined> =
      {
        pageParams: [undefined],
        pages: [
          {
            items: [
              makeRoomMessage("m1", "Seen before", 1),
              makeRoomMessage("m2", "Read inside room before flush", 2),
            ],
            page: { has_more: false },
            snapshot_room_seq: 2,
          },
        ],
      };
    queryClient.setQueryData(
      roomMessagesQueryKey("tenant-1", "room-me"),
      cachedTimeline,
    );

    // User leaves Another Me's room while rooms list still reports m1 (seq 1).
    rerender({
      activeRoomId: "room-other",
      rooms: makeRooms("m1", "Seen before", { latestRoomSeq: 1 }),
    });
    expect(result.current.arrivals).toEqual([]);

    // 60ms later, the coalesced rooms list flushes with m2 (seq 2) -> must NOT replay!
    rerender({
      activeRoomId: "room-other",
      rooms: makeRooms("m2", "Read inside room before flush", {
        latestRoomSeq: 2,
      }),
    });
    expect(result.current.arrivals).toEqual([]);

    // A later message m3 (seq 3) arriving while away DOES surface.
    rerender({
      activeRoomId: "room-other",
      rooms: makeRooms("m3", "Arrived after leaving", { latestRoomSeq: 3 }),
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m3"]);
    queryClient.clear();
  });
});

describe("useAnotherMeArrival real off-room resource.invalidated hint -> refresh -> bounded backfill", () => {
  it("recovers m2..m4 alongside older m1 as [m4, m3, m2] via hint -> rooms refresh -> bounded messages read (including out-of-order and duplicates)", async () => {
    const queryClient = new QueryClient();
    const roomsHistory: TeamHubRoomListItem[][] = [];
    const serverMessages: TeamHubMessage[] = [
      makeRoomMessage("m0", "Baseline", 1),
      makeRoomMessage("m1", "Older arrival m1", 2),
    ];

    // Active rooms query refreshed by real 60ms TeamHubEventSignalBatcher hints.
    let currentRooms = makeRooms("m0", "Baseline", { latestRoomSeq: 1 });
    const roomsQueryKey = tenantRoomsQueryKey("tenant-1");
    queryClient.setQueryDefaults(roomsQueryKey, {
      queryFn: async () => ({ items: currentRooms }),
    });
    const unsubscribeRooms = queryClient
      .getQueryCache()
      .subscribe(() => undefined);
    // Attach an active observer so refreshQueriesInBackground triggers refetch.
    const observerPromise = queryClient.fetchQuery({
      queryFn: async () => ({ items: currentRooms }),
      queryKey: roomsQueryKey,
    });
    await observerPromise;

    const { client, getMock } = createBackfillClient(async ({ limit }) => {
      // Return out-of-order + duplicate + ineligible internal/card-context entries
      // to verify strict filtering and room_seq ordering.
      expect(limit).toBeGreaterThanOrEqual(6);
      expect(limit).toBeLessThanOrEqual(12);
      return {
        data: {
          items: [
            makeRoomMessage("m1", "Older arrival m1", 2),
            makeRoomMessage("m3", "Third burst message", 4),
            makeRoomMessage("m-internal", "Internal runtime trace", 5, {
              message_kind: "agent_runtime" as TeamHubMessage["message_kind"],
            }),
            makeRoomMessage("m-card-ctx", "Card context reply", 6, {
              card_context_message_id: "card-99",
            }),
            makeRoomMessage("m2", "Second burst message", 3),
            makeRoomMessage("m3", "Third burst message", 4), // duplicate
            makeRoomMessage("m4", "Fourth burst message", 7),
          ],
          page: { has_more: false },
        },
      };
    });

    const { rerender, result } = renderHook(
      ({ rooms }: { rooms: TeamHubRoomListItem[] }) =>
        useAnotherMeArrival({
          accountId: "account-offroom",
          activeRoomId: "room-other",
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          client,
          queryClient,
          rooms,
          tenantId: "tenant-1",
        }),
      { initialProps: { rooms: currentRooms } },
    );

    expect(result.current.arrivals).toEqual([]);

    // Step 1: Single arrival m1 (seq 2) lands directly with zero backfill fetch.
    currentRooms = makeRooms("m1", "Older arrival m1", { latestRoomSeq: 2 });
    rerender({ rooms: currentRooms });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m1"]);
    expect(getMock).not.toHaveBeenCalled();

    // Step 2: Real off-room burst in TeamHub sends ONLY `resource.invalidated`
    // room hints (coalesced over 60ms) while server advances m2..m4 (seq 3..7).
    vi.useFakeTimers();
    const batcher = createTeamHubEventSignalBatcher(queryClient);
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    serverMessages.push(
      makeRoomMessage("m2", "Second burst message", 3),
      makeRoomMessage("m3", "Third burst message", 4),
      makeRoomMessage("m4", "Fourth burst message", 7),
    );
    currentRooms = makeRooms("m4", "Fourth burst message", {
      latestRoomSeq: 7,
      unreadCount: 4,
    });
    roomsHistory.push(currentRooms);

    act(() => {
      batcher.enqueue({
        hint: {
          id: "room-me",
          resource: "room",
          room_seq: 3,
          tenant_id: "tenant-1",
        },
        type: "resource.invalidated",
      });
      batcher.enqueue({
        hint: {
          id: "room-me",
          resource: "room",
          room_seq: 4,
          tenant_id: "tenant-1",
        },
        type: "resource.invalidated",
      });
      batcher.enqueue({
        hint: {
          id: "room-me",
          resource: "room",
          room_seq: 7,
          tenant_id: "tenant-1",
        },
        type: "resource.invalidated",
      });
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(EVENT_SIGNAL_BATCH_WINDOW_MS + 5);
    });
    vi.useRealTimers();

    // 60ms batcher coalesced all 3 off-room hints into ONE tenantRooms refresh.
    const roomListInvalidations = invalidateSpy.mock.calls.filter(
      ([filters]) =>
        JSON.stringify(filters?.queryKey) === JSON.stringify(roomsQueryKey),
    );
    expect(roomListInvalidations).toHaveLength(1);

    // Rerender with the refreshed room list (which only carries `latest_message: m4`).
    rerender({ rooms: currentRooms });

    // Bounded backfill runs ONCE for room-me and merges m4, m3, m2 cleanly,
    // excluding internal/card-context messages and capping older m1 out of top 3.
    await waitFor(() => {
      expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
        "m4",
        "m3",
        "m2",
      ]);
    });
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(getMock).toHaveBeenCalledWith(
      "/v0/rooms/{roomId}/messages",
      expect.objectContaining({
        params: expect.objectContaining({
          path: { roomId: "room-me" },
        }),
        signal: expect.any(AbortSignal),
      }),
    );

    batcher.dispose();
    unsubscribeRooms();
    queryClient.clear();
  });

  it("reads from existing roomMessages query cache without issuing a network request when cache already covers latest_room_seq", async () => {
    const queryClient = new QueryClient();
    const { client, getMock } = createBackfillClient(async () => ({
      data: { items: [], page: { has_more: false } },
    }));

    const { rerender, result } = renderHook(
      ({ rooms }: { rooms: TeamHubRoomListItem[] }) =>
        useAnotherMeArrival({
          accountId: "account-cache-hit",
          activeRoomId: "room-other",
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          client,
          queryClient,
          rooms,
          tenantId: "tenant-1",
        }),
      {
        initialProps: {
          rooms: makeRooms("m1", "Baseline", { latestRoomSeq: 1 }),
        },
      },
    );

    queryClient.setQueryData<
      InfiniteData<TeamHubMessagePage, string | undefined>
    >(roomMessagesQueryKey("tenant-1", "room-me"), {
      pageParams: [undefined],
      pages: [
        {
          items: [
            makeRoomMessage("m1", "Baseline", 1),
            makeRoomMessage("m2", "Cached second", 2),
            makeRoomMessage("m3", "Cached third", 3),
            makeRoomMessage("m4", "Cached fourth", 4),
          ],
          page: { has_more: false },
          snapshot_room_seq: 4,
        },
      ],
    });

    rerender({
      rooms: makeRooms("m4", "Cached fourth", {
        latestRoomSeq: 4,
        unreadCount: 3,
      }),
    });

    expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
      "m4",
      "m3",
      "m2",
    ]);
    expect(getMock).not.toHaveBeenCalled();
    queryClient.clear();
  });

  it("aborts and ignores stale in-flight backfill results on scope switch or room entry", async () => {
    let resolveInFlight:
      | ((value: {
          data: { items: TeamHubMessage[]; page: { has_more: boolean } };
        }) => void)
      | undefined;
    let capturedSignal: AbortSignal | undefined;

    const { client, getMock } = createBackfillClient(async ({ signal }) => {
      capturedSignal = signal;
      return await new Promise((resolve) => {
        resolveInFlight = resolve;
      });
    });

    const { rerender, result } = renderHook(
      ({
        accountId,
        activeRoomId,
        rooms,
        tenantId,
      }: {
        accountId: string;
        activeRoomId: string;
        rooms: TeamHubRoomListItem[];
        tenantId: string;
      }) =>
        useAnotherMeArrival({
          accountId,
          activeRoomId,
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          client,
          rooms,
          tenantId,
        }),
      {
        initialProps: {
          accountId: "account-a",
          activeRoomId: "room-other",
          rooms: makeRooms("m1", "Baseline", { latestRoomSeq: 1 }),
          tenantId: "tenant-1",
        },
      },
    );

    // Trigger multi-message jump -> starts in-flight backfill.
    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m4", "Fourth", { latestRoomSeq: 4, unreadCount: 3 }),
      tenantId: "tenant-1",
    });
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);

    // Switch tenant/account before the in-flight request finishes -> aborts and clears!
    rerender({
      accountId: "account-b",
      activeRoomId: "room-other",
      rooms: makeRooms("t2-m1", "Tenant 2 baseline", {
        latestRoomSeq: 1,
        tenantId: "tenant-2",
      }),
      tenantId: "tenant-2",
    });
    expect(capturedSignal?.aborted).toBe(true);
    expect(result.current.arrivals).toEqual([]);

    // Resolve stale tenant-1 response late -> must NEVER pollute tenant-2!
    await act(async () => {
      resolveInFlight?.({
        data: {
          items: [
            makeRoomMessage("m2", "Stale second", 2),
            makeRoomMessage("m3", "Stale third", 3),
            makeRoomMessage("m4", "Stale fourth", 4),
          ],
          page: { has_more: false },
        },
      });
      await Promise.resolve();
    });

    expect(result.current.arrivals).toEqual([]);
  });
});
