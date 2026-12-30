// @vitest-environment jsdom
import {
  type InfiniteData,
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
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
  roomSeq: number | undefined,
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
    created_at: `2026-11-15T10:00:0${Math.min(9, Math.max(0, roomSeq ?? 0))}Z`,
    id,
    message_kind: "conversation",
    raw_message: rawMessage,
    room_id: "room-me",
    ...(roomSeq !== undefined ? { room_seq: roomSeq } : {}),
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
    readonly authorKind?: "agent" | "human";
    readonly createdAt?: string;
    readonly latestMessageSeq?: number;
    readonly latestRoomSeq?: number;
    readonly readThroughRoomSeq?: number;
    readonly roomId?: string;
    readonly tenantId?: string;
    readonly unreadCount?: number;
  } = {},
): TeamHubRoomListItem[] {
  const {
    authorId = "actor-me",
    authorKind = "agent",
    createdAt = "2026-11-15T10:00:00Z",
    latestMessageSeq,
    latestRoomSeq = 1,
    readThroughRoomSeq = 0,
    roomId = "room-me",
    tenantId = "tenant-1",
    unreadCount = 1,
  } = options;
  const resolvedMessageSeq = latestMessageSeq ?? latestRoomSeq;
  return [
    {
      id: roomId,
      kind: "direct",
      latest_message: {
        author: {
          display_name: authorKind === "human" ? "Owner" : "Another Me",
          handle: authorKind === "human" ? "owner" : "another-me",
          id: authorId,
          kind: authorKind,
          tenant_id: tenantId,
        },
        created_at: createdAt,
        id: messageId,
        raw_message: rawMessage,
        room_seq: resolvedMessageSeq,
      },
      latest_room_seq: latestRoomSeq,
      name: "Another Me",
      read_through_room_seq: readThroughRoomSeq,
      tenant_id: tenantId,
      unread_mention_count: 0,
      unread_message_count: unreadCount,
      updated_at: createdAt,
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

function queryWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { readonly children: ReactNode }) {
    return createElement(
      QueryClientProvider,
      { client: queryClient },
      children,
    );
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

  it("matches collaboration.sql visibility criteria and rejects internal, null, invalid-seq, or out-of-scope messages", () => {
    expect(
      isEligibleAnotherMeBackfillMessage(
        makeRoomMessage("m2", "Visible reply", 2),
        scope,
      ),
    ).toBe(true);

    expect(
      isEligibleAnotherMeBackfillMessage(
        null as unknown as TeamHubMessage,
        scope,
      ),
    ).toBe(false);
    expect(
      isEligibleAnotherMeBackfillMessage(
        makeRoomMessage("m-nan", "NaN seq", Number.NaN),
        scope,
      ),
    ).toBe(false);
    expect(
      isEligibleAnotherMeBackfillMessage(
        makeRoomMessage("m-neg", "Negative seq", -1),
        scope,
      ),
    ).toBe(false);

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

    expect(
      isEligibleAnotherMeBackfillMessage(
        makeRoomMessage("m-card", "Card context reply", 6, {
          card_context_message_id: "card-1",
        }),
        scope,
      ),
    ).toBe(false);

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

    expect(mergeAnotherMeArrivals(list, item("m2"))).toBe(list);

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

    const s2 = nextArrivalAnnouncementState(s1, [
      arrival("m2", "Done."),
      arrival("m1", "Done."),
    ]);
    expect(s2.text).not.toBe(s1.text);
    expect(s2.text.replace(/\u200B/g, "")).toBe("Another Me: Done.");

    const s3 = nextArrivalAnnouncementState(s2, [
      arrival("m3", "Done."),
      arrival("m2", "Done."),
      arrival("m1", "Done."),
    ]);
    expect(s3.text).toBe("Another Me: Done.");
    expect(s3.text).not.toBe(s2.text);

    const afterDismissTop = nextArrivalAnnouncementState(s3, [
      arrival("m2", "Done."),
      arrival("m1", "Done."),
    ]);
    expect(afterDismissTop).toBe(s3);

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

    expect(result.current.arrivals).toEqual([]);
    expect(result.current.arrival).toBeUndefined();

    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m1", "First arrival", { latestRoomSeq: 2 }),
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m1"]);

    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m2", "Second arrival", { latestRoomSeq: 3 }),
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
      "m2",
      "m1",
    ]);

    const announcementBeforeDismiss = result.current.announcement;
    act(() => {
      result.current.dismiss("m2");
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m1"]);
    expect(result.current.announcement).toBe(announcementBeforeDismiss);

    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m3", "Third arrival", { latestRoomSeq: 4 }),
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
      "m3",
      "m1",
    ]);

    rerender({
      accountId: "account-a",
      activeRoomId: "room-me",
      rooms: makeRooms("m3", "Third arrival", { latestRoomSeq: 4 }),
    });
    expect(result.current.arrivals).toEqual([]);

    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m3", "Third arrival", { latestRoomSeq: 4 }),
    });
    expect(result.current.arrivals).toEqual([]);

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

  it("F1: handles multi-page in-room history [51..100], [1..50] (>32 IDs) with monotonic seenSeq and zero infinite re-renders", () => {
    const queryClient = new QueryClient();
    const page0Items = Array.from({ length: 50 }, (_, index) =>
      makeRoomMessage(`m-${51 + index}`, `History ${51 + index}`, 51 + index),
    );
    const page1Items = Array.from({ length: 50 }, (_, index) =>
      makeRoomMessage(`m-${1 + index}`, `History ${1 + index}`, 1 + index),
    );
    queryClient.setQueryData<
      InfiniteData<TeamHubMessagePage, string | undefined>
    >(roomMessagesQueryKey("tenant-1", "room-me"), {
      pageParams: [undefined, "m-51"],
      pages: [
        {
          items: page0Items,
          page: { has_more: true, next_cursor: "m-51" },
          snapshot_room_seq: 100,
        },
        {
          items: page1Items,
          page: { has_more: false },
          snapshot_room_seq: 100,
        },
      ],
    });

    let renderCount = 0;
    const { rerender, result } = renderHook(
      ({
        activeRoomId,
        rooms,
      }: {
        activeRoomId: string;
        rooms: TeamHubRoomListItem[];
      }) => {
        renderCount += 1;
        return useAnotherMeArrival({
          accountId: "account-f1",
          activeRoomId,
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          queryClient,
          rooms,
          tenantId: "tenant-1",
        });
      },
      {
        initialProps: {
          activeRoomId: "room-me",
          rooms: makeRooms("m-100", "History 100", { latestRoomSeq: 100 }),
        },
      },
    );

    // Must settle cleanly in <= 3 renders (never looping on 33 vs 32 dismissedIds).
    expect(renderCount).toBeLessThanOrEqual(3);
    expect(result.current.arrivals).toEqual([]);

    // Lagged room list update (m-98 while cache has m-100) still settles without looping.
    const rendersBeforeLagged = renderCount;
    rerender({
      activeRoomId: "room-me",
      rooms: makeRooms("m-98", "History 98", { latestRoomSeq: 98 }),
    });
    expect(renderCount - rendersBeforeLagged).toBeLessThanOrEqual(3);
    expect(result.current.arrivals).toEqual([]);

    // Leave room -> neither m-99 nor m-100 replays.
    rerender({
      activeRoomId: "room-other",
      rooms: makeRooms("m-100", "History 100", { latestRoomSeq: 100 }),
    });
    expect(result.current.arrivals).toEqual([]);

    // Truly new m-101 arriving after leaving surfaces cleanly.
    rerender({
      activeRoomId: "room-other",
      rooms: makeRooms("m-101", "New after exit", { latestRoomSeq: 101 }),
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m-101"]);
    queryClient.clear();
  });

  it("F3: ignores older paginated page snapshot_room_seq=54 so cache m2..51 + older page m1(snapshot=54) neither skips backfill nor suppresses m52..54", async () => {
    const queryClient = new QueryClient();
    const page0Items = Array.from({ length: 50 }, (_, index) =>
      makeRoomMessage(`m-${2 + index}`, `Msg ${2 + index}`, 2 + index),
    );
    const page1Items = [makeRoomMessage("m-1", "Msg 1", 1)];
    queryClient.setQueryData<
      InfiniteData<TeamHubMessagePage, string | undefined>
    >(roomMessagesQueryKey("tenant-1", "room-me"), {
      pageParams: [undefined, "m-2"],
      pages: [
        {
          items: page0Items,
          page: { has_more: true, next_cursor: "m-2" },
          snapshot_room_seq: 51,
        },
        {
          // Global snapshot_room_seq observed while scrolling older history!
          items: page1Items,
          page: { has_more: false },
          snapshot_room_seq: 54,
        },
      ],
    });

    const { client, getMock } = createBackfillClient(async () => ({
      data: {
        items: [
          makeRoomMessage("m-51", "Msg 51", 51),
          makeRoomMessage("m-52", "Msg 52", 52),
          makeRoomMessage("m-53", "Msg 53", 53),
          makeRoomMessage("m-54", "Msg 54", 54),
        ],
        page: { has_more: false },
      },
    }));

    // Start inside room with paginated cache, then leave room: watermark MUST
    // be 51 (from actual cached messages), NOT 54 (from older page's global snapshot).
    const { rerender, result } = renderHook(
      ({
        activeRoomId,
        rooms,
      }: {
        activeRoomId: string;
        rooms: TeamHubRoomListItem[];
      }) =>
        useAnotherMeArrival({
          accountId: "account-f3",
          activeRoomId,
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          client,
          queryClient,
          rooms,
          tenantId: "tenant-1",
        }),
      {
        initialProps: {
          activeRoomId: "room-me",
          rooms: makeRooms("m-51", "Msg 51", { latestRoomSeq: 51 }),
        },
      },
    );

    rerender({
      activeRoomId: "room-other",
      rooms: makeRooms("m-51", "Msg 51", { latestRoomSeq: 51 }),
    });
    expect(result.current.arrivals).toEqual([]);

    // Burst m52..54 arrives while away: cache does NOT cover 54 -> must backfill and surface all 3!
    rerender({
      activeRoomId: "room-other",
      rooms: makeRooms("m-54", "Msg 54", { latestRoomSeq: 54, unreadCount: 3 }),
    });

    await waitFor(() => {
      expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
        "m-54",
        "m-53",
        "m-52",
      ]);
    });
    expect(getMock).toHaveBeenCalledTimes(1);
    queryClient.clear();
  });

  it("F4: dismissAll aborts in-flight 1->4 backfill and advances suppression watermark without resurrection or false announcement, while single dismiss stays independent", async () => {
    let resolveBurst1:
      | ((value: {
          data: { items: TeamHubMessage[]; page: { has_more: boolean } };
        }) => void)
      | undefined;
    let burst1Signal: AbortSignal | undefined;
    let callNum = 0;

    const { client, getMock } = createBackfillClient(async ({ signal }) => {
      callNum += 1;
      if (callNum === 1) {
        burst1Signal = signal;
        return await new Promise((resolve) => {
          resolveBurst1 = resolve;
        });
      }
      // Second burst returns old evicted m1..m4 alongside new m5..m6.
      return {
        data: {
          items: [
            makeRoomMessage("m1", "Evicted first", 1),
            makeRoomMessage("m2", "Delayed second", 2),
            makeRoomMessage("m3", "Delayed third", 3),
            makeRoomMessage("m4", "Delayed fourth", 4),
            makeRoomMessage("m5", "Fresh fifth", 5),
            makeRoomMessage("m6", "Fresh sixth", 6),
          ],
          page: { has_more: false },
        },
      };
    });

    const { rerender, result } = renderHook(
      ({ rooms }: { rooms: TeamHubRoomListItem[] }) =>
        useAnotherMeArrival({
          accountId: "account-f4",
          activeRoomId: "room-other",
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          client,
          rooms,
          tenantId: "tenant-1",
        }),
      {
        initialProps: {
          rooms: makeRooms("m0", "Baseline", { latestRoomSeq: 0 }),
        },
      },
    );

    // Burst 1 -> 4 starts in-flight backfill while bottom banner displays m4.
    rerender({
      rooms: makeRooms("m4", "Delayed fourth", {
        latestRoomSeq: 4,
        unreadCount: 4,
      }),
    });
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m4"]);
    expect(burst1Signal?.aborted).toBe(false);

    // User clicks dismissAll on bottom banner before backfill resolves.
    act(() => {
      result.current.dismissAll();
    });
    expect(burst1Signal?.aborted).toBe(true);
    expect(result.current.arrivals).toEqual([]);
    expect(result.current.announcement).toBe("");

    // Delayed response resolves late -> MUST NOT resurrect m1..m4 or falsely announce!
    await act(async () => {
      resolveBurst1?.({
        data: {
          items: [
            makeRoomMessage("m1", "Evicted first", 1),
            makeRoomMessage("m2", "Delayed second", 2),
            makeRoomMessage("m3", "Delayed third", 3),
            makeRoomMessage("m4", "Delayed fourth", 4),
          ],
          page: { has_more: false },
        },
      });
      await Promise.resolve();
    });
    expect(result.current.arrivals).toEqual([]);
    expect(result.current.announcement).toBe("");

    // Subsequent burst 4 -> 6 surfaces ONLY [m6, m5] (never resurrects evicted m1..m4),
    // and single-card dismiss(m6) leaves m5 visible independently!
    rerender({
      rooms: makeRooms("m6", "Fresh sixth", {
        latestRoomSeq: 6,
        unreadCount: 2,
      }),
    });
    await waitFor(() => {
      expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
        "m6",
        "m5",
      ]);
    });
    act(() => {
      result.current.dismiss("m6");
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m5"]);
  });

  it("F5: preserves Quiet Hold end boundary so lifting Quiet Hold before the 60ms refresh flushes suppresses held messages while later messages arrive", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-15T10:00:00.000Z"));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let serverRooms = makeRooms("m1", "Baseline", {
      createdAt: "2026-11-15T09:59:50.000Z",
      latestRoomSeq: 1,
    });
    const roomsKey = tenantRoomsQueryKey("tenant-1");

    const { result } = renderHook(
      () => {
        const roomsQuery = useQuery({
          queryFn: async () => ({ items: serverRooms }),
          queryKey: roomsKey,
        });
        return useAnotherMeArrival({
          accountId: "account-f5-boundary",
          activeRoomId: "room-other",
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          queryClient,
          rooms: roomsQuery.data?.items,
          tenantId: "tenant-1",
        });
      },
      { wrapper: queryWrapper(queryClient) },
    );

    // Let initial rooms query settle.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.arrivals).toEqual([]);

    // Enable Quiet Hold at 10:00:05Z.
    vi.setSystemTime(new Date("2026-11-15T10:00:05.000Z"));
    act(() => {
      writeQuietUntil("account-f5-boundary", Date.now() + 60_000);
    });

    const batcher = createTeamHubEventSignalBatcher(queryClient);

    // At 10:00:10.000Z (during Quiet Hold), m2 is created and enters 60ms batcher.
    vi.setSystemTime(new Date("2026-11-15T10:00:10.000Z"));
    serverRooms = makeRooms("m2", "Created during quiet hold", {
      createdAt: "2026-11-15T10:00:10.000Z",
      latestRoomSeq: 2,
    });
    act(() => {
      batcher.enqueue({
        hint: {
          id: "room-me",
          resource: "room",
          room_seq: 2,
          tenant_id: "tenant-1",
        },
        type: "resource.invalidated",
      });
    });

    // At 10:00:10.020Z (BEFORE 60ms batcher flushes!), user lifts Quiet Hold.
    vi.setSystemTime(new Date("2026-11-15T10:00:10.020Z"));
    act(() => {
      writeQuietUntil("account-f5-boundary", undefined);
    });

    // Flush the 60ms batcher at 10:00:10.070Z -> m2 MUST NOT replay!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EVENT_SIGNAL_BATCH_WINDOW_MS + 10);
    });
    expect(result.current.arrivals).toEqual([]);

    // At 10:00:11.000Z (after Quiet Hold ended), truly new m3 arrives -> MUST surface!
    vi.setSystemTime(new Date("2026-11-15T10:00:11.000Z"));
    serverRooms = makeRooms("m3", "Truly new after unhold", {
      createdAt: "2026-11-15T10:00:11.000Z",
      latestRoomSeq: 3,
    });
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
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EVENT_SIGNAL_BATCH_WINDOW_MS + 10);
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m3"]);

    batcher.dispose();
    queryClient.clear();
  });

  it("F6: does not set an empty baseline on rooms=[], stays quiet on first m50, resets/aborts when room disappears, and safely filters cross-tenant/null/non-finite data", async () => {
    let capturedSignal: AbortSignal | undefined;
    const { client, getMock } = createBackfillClient(async ({ signal }) => {
      capturedSignal = signal;
      return await new Promise(() => undefined);
    });

    const { rerender, result } = renderHook(
      ({ rooms }: { rooms: TeamHubRoomListItem[] }) =>
        useAnotherMeArrival({
          accountId: "account-f6",
          activeRoomId: "room-other",
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          client,
          rooms,
          tenantId: "tenant-1",
        }),
      {
        initialProps: {
          rooms: [
            null as unknown as TeamHubRoomListItem,
            ...makeRooms("m-foreign", "Cross-tenant leak", {
              latestRoomSeq: 99,
              tenantId: "tenant-other",
            }),
          ],
        },
      },
    );

    // Neither empty/null nor cross-tenant rooms set a baseline or alert.
    expect(result.current.arrivals).toEqual([]);
    expect(getMock).not.toHaveBeenCalled();

    // Also render with strictly empty `rooms: []`.
    rerender({ rooms: [] });
    expect(result.current.arrivals).toEqual([]);

    // First real appearance of tenant-1 room-me with m50 establishes silent baseline (0 alert, 0 fetch).
    rerender({
      rooms: makeRooms("m50", "Existing history m50", {
        latestRoomSeq: 50,
        unreadCount: 1,
      }),
    });
    expect(result.current.arrivals).toEqual([]);
    expect(getMock).not.toHaveBeenCalled();

    // Non-finite seq jump does not throw or trigger backfill.
    rerender({
      rooms: makeRooms("m50", "Existing history m50", {
        latestMessageSeq: Number.NaN,
        latestRoomSeq: Number.POSITIVE_INFINITY,
      }),
    });
    expect(result.current.arrivals).toEqual([]);
    expect(getMock).not.toHaveBeenCalled();

    // Jump 50 -> 53 starts in-flight backfill and queues m53.
    rerender({
      rooms: makeRooms("m53", "Arrived m53", {
        latestRoomSeq: 53,
        unreadCount: 3,
      }),
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m53"]);
    expect(result.current.announcement).toContain("Arrived m53");
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);

    // Room disappears from rooms list -> immediately clears queue, clears announcement, aborts in-flight fetch.
    rerender({ rooms: [] });
    expect(result.current.arrivals).toEqual([]);
    expect(result.current.announcement).toBe("");
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("F10: skips redundant backfill on metadata-only seq jump (unread=0, latest_message unchanged) while still backfilling human-tail bursts", async () => {
    const { client, getMock } = createBackfillClient(async () => ({
      data: {
        items: [
          makeRoomMessage("m10", "Baseline m10", 10),
          makeRoomMessage("m11", "Another Me first burst", 15),
          makeRoomMessage("m12", "Another Me second burst", 16),
          makeRoomMessage("m13", "Human trailing reply", 17, {
            author: {
              display_name: "Owner",
              id: "actor-owner",
              kind: "human",
              tenant_id: "tenant-1",
            },
          }),
        ],
        page: { has_more: false },
      },
    }));

    const { rerender, result } = renderHook(
      ({ rooms }: { rooms: TeamHubRoomListItem[] }) =>
        useAnotherMeArrival({
          accountId: "account-f10",
          activeRoomId: "room-other",
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          client,
          rooms,
          tenantId: "tenant-1",
        }),
      {
        initialProps: {
          rooms: makeRooms("m10", "Baseline m10", {
            latestMessageSeq: 10,
            latestRoomSeq: 10,
            unreadCount: 0,
          }),
        },
      },
    );

    // Metadata-only seq jump (e.g. reactions/pins/member updates): latest_room_seq 10 -> 14,
    // unread_message_count=0, latest_message unchanged -> ZERO backfill calls!
    rerender({
      rooms: makeRooms("m10", "Baseline m10", {
        latestMessageSeq: 10,
        latestRoomSeq: 14,
        unreadCount: 0,
      }),
    });
    expect(getMock).not.toHaveBeenCalled();
    expect(result.current.arrivals).toEqual([]);

    // Human-tail burst: Another Me sends m11, m12 and Human sends m13 at seq 17 ->
    // latest_message changes to human m13 (seq 17 > tracked 14 + 1) -> MUST backfill [m12, m11]!
    rerender({
      rooms: makeRooms("m13", "Human trailing reply", {
        authorId: "actor-owner",
        authorKind: "human",
        latestMessageSeq: 17,
        latestRoomSeq: 17,
        unreadCount: 2,
      }),
    });
    await waitFor(() => {
      expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
        "m12",
        "m11",
      ]);
    });
    expect(getMock).toHaveBeenCalledTimes(1);
  });
});

describe("F12: real useQuery / QueryObserver driven off-room resource.invalidated hint refreshes", () => {
  it("recovers m2..m4 alongside older m1 as [m4, m3, m2] and handles rapid consecutive off-room bursts without manual rerender", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const roomsKey = tenantRoomsQueryKey("tenant-1");

    let serverRooms = makeRooms("m0", "Baseline", { latestRoomSeq: 1 });
    let serverBackfillItems: TeamHubMessage[] = [
      makeRoomMessage("m0", "Baseline", 1),
    ];

    const { client, getMock } = createBackfillClient(async ({ limit }) => {
      expect(limit).toBeGreaterThanOrEqual(6);
      expect(limit).toBeLessThanOrEqual(12);
      return {
        data: {
          items: serverBackfillItems,
          page: { has_more: false },
        },
      };
    });

    const { result } = renderHook(
      () => {
        const roomsQuery = useQuery({
          queryFn: async () => ({ items: serverRooms }),
          queryKey: roomsKey,
        });
        return useAnotherMeArrival({
          accountId: "account-f12",
          activeRoomId: "room-other",
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          client,
          queryClient,
          rooms: roomsQuery.data?.items,
          tenantId: "tenant-1",
        });
      },
      { wrapper: queryWrapper(queryClient) },
    );

    // Wait for real QueryObserver baseline load.
    await waitFor(() => {
      expect(queryClient.getQueryData(roomsKey)).toBeDefined();
    });
    expect(result.current.arrivals).toEqual([]);

    const batcher = createTeamHubEventSignalBatcher(queryClient, 20);

    // Wave 1: Single off-room message m1 via real hint -> QueryObserver refetch (0 backfill).
    serverRooms = makeRooms("m1", "Older arrival m1", { latestRoomSeq: 2 });
    act(() => {
      batcher.enqueue({
        hint: {
          id: "room-me",
          resource: "room",
          room_seq: 2,
          tenant_id: "tenant-1",
        },
        type: "resource.invalidated",
      });
    });
    await waitFor(() => {
      expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m1"]);
    });
    expect(getMock).not.toHaveBeenCalled();

    // Wave 2: Rapid 60ms coalesced off-room burst m2..m4 (with out-of-order,
    // duplicate, null, internal agent_runtime, and card_context items).
    serverBackfillItems = [
      makeRoomMessage("m1", "Older arrival m1", 2),
      null as unknown as TeamHubMessage,
      makeRoomMessage("m3", "Third burst message", 4),
      makeRoomMessage("m-internal", "Internal runtime trace", 5, {
        message_kind: "agent_runtime" as TeamHubMessage["message_kind"],
      }),
      makeRoomMessage("m-card-ctx", "Card context reply", 6, {
        card_context_message_id: "card-99",
      }),
      makeRoomMessage("m2", "Second burst message", 3),
      makeRoomMessage("m3", "Third burst message", 4),
      makeRoomMessage("m4", "Fourth burst message", 7),
    ];
    serverRooms = makeRooms("m4", "Fourth burst message", {
      latestRoomSeq: 7,
      unreadCount: 4,
    });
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

    await waitFor(() => {
      expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
        "m4",
        "m3",
        "m2",
      ]);
    });
    expect(getMock).toHaveBeenCalledTimes(1);

    // Wave 3: Immediate consecutive off-room message m5 via real hint -> [m5, m4, m3].
    serverRooms = makeRooms("m5", "Fifth rapid arrival", {
      latestRoomSeq: 8,
      unreadCount: 5,
    });
    act(() => {
      batcher.enqueue({
        hint: {
          id: "room-me",
          resource: "room",
          room_seq: 8,
          tenant_id: "tenant-1",
        },
        type: "resource.invalidated",
      });
    });
    await waitFor(() => {
      expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
        "m5",
        "m4",
        "m3",
      ]);
    });
    expect(getMock).toHaveBeenCalledTimes(1);

    batcher.dispose();
    queryClient.clear();
  });

  it("aborts and ignores stale in-flight backfill results on scope switch", async () => {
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

    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m4", "Fourth", { latestRoomSeq: 4, unreadCount: 3 }),
      tenantId: "tenant-1",
    });
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);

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

describe("R4 P2 & P3 regressions", () => {
  it("P2-1: does not treat a cached page ending at seq 10 plus locally appended human m13 as covering 11/12; backfills [m12, m11]", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(roomMessagesQueryKey("tenant-1", "room-me"), {
      pageParams: [undefined],
      pages: [
        {
          items: [
            makeRoomMessage("m10", "Cached tenth", 10),
            makeRoomMessage("m13", "Locally appended human reply", 13, {
              author: {
                display_name: "Owner",
                id: "actor-owner",
                kind: "human",
                tenant_id: "tenant-1",
              },
            }),
          ],
          page: { has_more: false },
          snapshot_room_seq: 10,
        },
      ],
    });

    const { client, getMock } = createBackfillClient(async () => ({
      data: {
        items: [
          makeRoomMessage("m10", "Cached tenth", 10),
          makeRoomMessage("m11", "Missed eleventh", 11),
          makeRoomMessage("m12", "Missed twelfth", 12),
          makeRoomMessage("m13", "Locally appended human reply", 13, {
            author: {
              display_name: "Owner",
              id: "actor-owner",
              kind: "human",
              tenant_id: "tenant-1",
            },
          }),
        ],
        page: { has_more: false },
      },
    }));

    const { rerender, result } = renderHook(
      ({ rooms }: { rooms: TeamHubRoomListItem[] }) =>
        useAnotherMeArrival({
          accountId: "account-p2-1",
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
          rooms: makeRooms("m10", "Cached tenth", {
            latestMessageSeq: 10,
            latestRoomSeq: 10,
          }),
        },
      },
    );

    rerender({
      rooms: makeRooms("m13", "Locally appended human reply", {
        authorId: "actor-owner",
        authorKind: "human",
        latestMessageSeq: 13,
        latestRoomSeq: 13,
        unreadCount: 2,
      }),
    });

    await waitFor(() => {
      expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
        "m12",
        "m11",
      ]);
    });
    expect(getMock).toHaveBeenCalledTimes(1);
    queryClient.clear();
  });

  it("P2-2: aligns Quiet Hold boundaries under ±3s client clock skew, preserves unmuted gap 140 between holds 100-110 and 200-210, and clears activeHold when lifted in-room", async () => {
    vi.useFakeTimers();

    for (const skewMs of [3_000, -3_000]) {
      const accountId = `account-p2-2-skew-${skewMs}`;
      const baseServerMs = Date.parse("2026-11-15T10:00:00.000Z");
      const setServerTime = (offsetSec: number) => {
        vi.setSystemTime(baseServerMs + offsetSec * 1_000 + skewMs);
      };
      const serverIso = (offsetSec: number) =>
        new Date(baseServerMs + offsetSec * 1_000).toISOString();

      const observedIds: string[][] = [];
      let backfillItems: TeamHubMessage[] = [];
      const { client } = createBackfillClient(async () => ({
        data: { items: backfillItems, page: { has_more: false } },
      }));

      setServerTime(0);
      const { rerender, result, unmount } = renderHook(
        ({
          activeRoomId,
          rooms,
        }: {
          activeRoomId: string;
          rooms: TeamHubRoomListItem[];
        }) => {
          const out = useAnotherMeArrival({
            accountId,
            activeRoomId,
            agentActorId: "actor-me",
            anotherMeRoomId: "room-me",
            client,
            rooms,
            tenantId: "tenant-1",
          });
          observedIds.push(out.arrivals.map((a) => a.messageId));
          return out;
        },
        {
          initialProps: {
            activeRoomId: "room-other",
            rooms: makeRooms("m1", "Baseline", {
              createdAt: serverIso(-30),
              latestRoomSeq: 1,
            }),
          },
        },
      );

      // Hold 1: server [100s..110s], client skewed by ±3s.
      setServerTime(100);
      act(() => {
        writeQuietUntil(accountId, Date.now() + 60_000);
      });
      setServerTime(110);
      act(() => {
        writeQuietUntil(accountId, undefined);
      });

      // Flush m2 created at 109.98s (during Hold 1) 50ms after unhold -> suppressed with zero flash!
      observedIds.length = 0;
      setServerTime(110.05);
      rerender({
        activeRoomId: "room-other",
        rooms: makeRooms("m2", "Held during window 1", {
          createdAt: serverIso(109.98),
          latestRoomSeq: 2,
        }),
      });
      expect(result.current.arrivals).toEqual([]);
      expect(observedIds.every((ids) => !ids.includes("m2"))).toBe(true);

      // Hold 2: server [200s..210s] (disjoint from [100s..110s]).
      setServerTime(200);
      act(() => {
        writeQuietUntil(accountId, Date.now() + 60_000);
      });
      setServerTime(210);
      act(() => {
        writeQuietUntil(accountId, undefined);
      });

      // Backfill at 215s returns: held1 (105s), unmuted gap (140s), held2 (205s), post (215s).
      // Must NOT swallow gap 140s, MUST suppress 105s and 205s!
      backfillItems = [
        makeRoomMessage("m-held1", "During hold 1", 3, {
          created_at: serverIso(105),
        }),
        makeRoomMessage("m-gap140", "Unmuted gap message", 4, {
          created_at: serverIso(140),
        }),
        makeRoomMessage("m-held2", "During hold 2", 5, {
          created_at: serverIso(205),
        }),
        makeRoomMessage("m-post", "After hold 2", 6, {
          created_at: serverIso(215),
        }),
      ];
      setServerTime(215.05);
      rerender({
        activeRoomId: "room-other",
        rooms: makeRooms("m-post", "After hold 2", {
          createdAt: serverIso(215),
          latestRoomSeq: 6,
          unreadCount: 4,
        }),
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
        "m-post",
        "m-gap140",
      ]);

      // In-room Quiet Hold lift MUST clear activeHold so leaving immediately leaves no residual suppression.
      setServerTime(300);
      rerender({
        activeRoomId: "room-me",
        rooms: makeRooms("m-post", "After hold 2", {
          createdAt: serverIso(215),
          latestRoomSeq: 6,
        }),
      });
      act(() => {
        writeQuietUntil(accountId, Date.now() + 60_000);
      });
      setServerTime(305);
      act(() => {
        writeQuietUntil(accountId, undefined);
      });
      // Leave room at 306s and receive new message m7 at 306.5s -> must NOT be swallowed!
      setServerTime(306);
      rerender({
        activeRoomId: "room-other",
        rooms: makeRooms("m-post", "After hold 2", {
          createdAt: serverIso(215),
          latestRoomSeq: 6,
        }),
      });
      setServerTime(306.55);
      rerender({
        activeRoomId: "room-other",
        rooms: makeRooms("m7", "Fresh after in-room unhold", {
          createdAt: serverIso(306.5),
          latestRoomSeq: 7,
          unreadCount: 1,
        }),
      });
      expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m7"]);
      unmount();
    }
  });

  it("P2-3: transient missing anotherMeRoomId clears/aborts without replaying old m4/m8 on recovery, and agentActorId change separates scope and aborts old GET", async () => {
    const signals: AbortSignal[] = [];
    const { client, getMock } = createBackfillClient(async ({ signal }) => {
      if (signal) signals.push(signal);
      return await new Promise(() => undefined);
    });

    interface TransientRoomHookProps {
      agentActorId: string;
      anotherMeRoomId: string | undefined;
      rooms: TeamHubRoomListItem[];
    }
    const initialProps: TransientRoomHookProps = {
      agentActorId: "actor-me",
      anotherMeRoomId: "room-me",
      rooms: makeRooms("m1", "Baseline", { latestRoomSeq: 1 }),
    };
    const { rerender, result } = renderHook(
      ({ agentActorId, anotherMeRoomId, rooms }: TransientRoomHookProps) =>
        useAnotherMeArrival({
          accountId: "account-p2-3",
          activeRoomId: "room-other",
          agentActorId,
          anotherMeRoomId,
          client,
          rooms,
          tenantId: "tenant-1",
        }),
      { initialProps },
    );

    // Jump 1 -> 4 starts GET #1 and shows m4.
    rerender({
      agentActorId: "actor-me",
      anotherMeRoomId: "room-me",
      rooms: makeRooms("m4", "Old fourth", {
        latestRoomSeq: 4,
        unreadCount: 3,
      }),
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m4"]);
    expect(result.current.announcement).toContain("Old fourth");
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    // Transient missing anotherMeRoomId -> clears queue + announcement, aborts GET #1.
    rerender({
      agentActorId: "actor-me",
      anotherMeRoomId: undefined,
      rooms: makeRooms("m4", "Old fourth", {
        latestRoomSeq: 4,
        unreadCount: 3,
      }),
    });
    expect(result.current.arrivals).toEqual([]);
    expect(result.current.announcement).toBe("");
    expect(signals[0]?.aborted).toBe(true);

    // Recover same room at m8 -> establishes silent fresh baseline (NO replay of old m4 or m8, 0 GET).
    rerender({
      agentActorId: "actor-me",
      anotherMeRoomId: "room-me",
      rooms: makeRooms("m8", "Existing eighth on recovery", {
        latestRoomSeq: 8,
        unreadCount: 1,
      }),
    });
    expect(result.current.arrivals).toEqual([]);
    expect(getMock).toHaveBeenCalledTimes(1);

    // Jump 8 -> 11 starts GET #2, then agentActorId changes -> MUST abort GET #2 and reset scope!
    rerender({
      agentActorId: "actor-me",
      anotherMeRoomId: "room-me",
      rooms: makeRooms("m11", "Eleventh", {
        latestRoomSeq: 11,
        unreadCount: 3,
      }),
    });
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(signals[1]?.aborted).toBe(false);

    rerender({
      agentActorId: "actor-me-v2",
      anotherMeRoomId: "room-me",
      rooms: makeRooms("m11", "Eleventh", {
        latestRoomSeq: 11,
        unreadCount: 3,
      }),
    });
    expect(signals[1]?.aborted).toBe(true);
    expect(result.current.arrivals).toEqual([]);
  });

  it("P2-5: inherits earliest unfinished lower bound when 1->4 backfill is preempted by human m6 (returns [m5, m4, m3]) while still respecting read-through and dismissAll", async () => {
    let callIndex = 0;
    const signals: AbortSignal[] = [];
    const resolvers: Array<
      (value: {
        data: { items: TeamHubMessage[]; page: { has_more: boolean } };
      }) => void
    > = [];

    const { client, getMock } = createBackfillClient(async ({ signal }) => {
      callIndex += 1;
      if (signal) signals.push(signal);
      return await new Promise((resolve) => {
        resolvers.push(resolve);
      });
    });

    const { rerender, result } = renderHook(
      ({ rooms }: { rooms: TeamHubRoomListItem[] }) =>
        useAnotherMeArrival({
          accountId: "account-p2-5",
          activeRoomId: "room-other",
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          client,
          rooms,
          tenantId: "tenant-1",
        }),
      {
        initialProps: {
          rooms: makeRooms("m1", "Baseline", { latestRoomSeq: 1 }),
        },
      },
    );

    // Burst 1: 1 -> 4 starts GET #1 (fromSeq=1) and shows m4.
    rerender({
      rooms: makeRooms("m4", "Fourth", { latestRoomSeq: 4, unreadCount: 3 }),
    });
    expect(callIndex).toBe(1);
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m4"]);

    // Before GET #1 resolves, Another Me sends m5 and Human sends m6 -> preempts GET #1, inherits fromSeq=1!
    rerender({
      rooms: makeRooms("m6", "Human sixth", {
        authorId: "actor-owner",
        authorKind: "human",
        latestMessageSeq: 6,
        latestRoomSeq: 6,
        unreadCount: 4,
      }),
    });
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    // Resolve GET #2 with m1..m6 -> MUST recover [m5, m4, m3] (does NOT drop m3!).
    await act(async () => {
      resolvers[1]?.({
        data: {
          items: [
            makeRoomMessage("m1", "Baseline", 1),
            makeRoomMessage("m2", "Second", 2),
            makeRoomMessage("m3", "Third", 3),
            makeRoomMessage("m4", "Fourth", 4),
            makeRoomMessage("m5", "Fifth", 5),
            makeRoomMessage("m6", "Human sixth", 6, {
              author: {
                display_name: "Owner",
                id: "actor-owner",
                kind: "human",
                tenant_id: "tenant-1",
              },
            }),
          ],
          page: { has_more: false },
        },
      });
      await Promise.resolve();
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
      "m5",
      "m4",
      "m3",
    ]);

    // Verify dismissAll still forms a hard boundary that blocks earlier seqs on subsequent preemption.
    act(() => {
      result.current.dismissAll();
    });
    expect(result.current.arrivals).toEqual([]);

    rerender({
      rooms: makeRooms("m9", "Human ninth", {
        authorId: "actor-owner",
        authorKind: "human",
        latestMessageSeq: 9,
        latestRoomSeq: 9,
        readThroughRoomSeq: 7,
        unreadCount: 1,
      }),
    });
    await act(async () => {
      resolvers[2]?.({
        data: {
          items: [
            makeRoomMessage("m5", "Dismissed fifth", 5),
            makeRoomMessage("m7", "Read seventh", 7),
            makeRoomMessage("m8", "Fresh eighth", 8),
            makeRoomMessage("m9", "Human ninth", 9, {
              author: {
                display_name: "Owner",
                id: "actor-owner",
                kind: "human",
                tenant_id: "tenant-1",
              },
            }),
          ],
          page: { has_more: false },
        },
      });
      await Promise.resolve();
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m8"]);
  });

  it("P3: rejects negative/Infinity room_seq instead of degrading to unsequenced, ignores foreign seq 200 latest_message, and suppresses cached m2 synchronously on same-render room leave", () => {
    // Negative and Infinity seqs must be rejected outright by anotherMeArrival.
    expect(
      anotherMeArrival({
        agentActorId: "actor-me",
        held: false,
        here: false,
        latest: {
          authorId: "actor-me",
          authorName: "Another Me",
          id: "m-neg",
          raw: "Invalid negative seq",
          roomSeq: -5,
        },
        seenId: "m1",
      }),
    ).toBeUndefined();
    expect(
      anotherMeArrival({
        agentActorId: "actor-me",
        held: false,
        here: false,
        latest: {
          authorId: "actor-me",
          authorName: "Another Me",
          id: "m-inf",
          raw: "Invalid infinity seq",
          roomSeq: Number.POSITIVE_INFINITY,
        },
        seenId: "m1",
      }),
    ).toBeUndefined();

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(roomMessagesQueryKey("tenant-1", "room-me"), {
      pageParams: [undefined],
      pages: [
        {
          items: [
            makeRoomMessage("m1", "Baseline", 1),
            makeRoomMessage("m2", "Viewed while in-room", 2),
          ],
          page: { has_more: false },
          snapshot_room_seq: 2,
        },
      ],
    });

    const renderLog: Array<{
      readonly announcement: string;
      readonly ids: string[];
    }> = [];

    const { rerender, result } = renderHook(
      ({
        activeRoomId,
        rooms,
      }: {
        activeRoomId: string;
        rooms: TeamHubRoomListItem[];
      }) => {
        const out = useAnotherMeArrival({
          accountId: "account-p3",
          activeRoomId,
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          queryClient,
          rooms,
          tenantId: "tenant-1",
        });
        renderLog.push({
          announcement: out.announcement,
          ids: out.arrivals.map((a) => a.messageId),
        });
        return out;
      },
      {
        initialProps: {
          activeRoomId: "room-me",
          rooms: makeRooms("m1", "Baseline", { latestRoomSeq: 1 }),
        },
      },
    );

    // Same-render leave: switch activeRoomId away from room-me while rooms now carries m2 (already in cache).
    // m2 MUST be suppressed on the leave render itself (zero transient flash or announcement!).
    renderLog.length = 0;
    rerender({
      activeRoomId: "room-other",
      rooms: makeRooms("m2", "Viewed while in-room", { latestRoomSeq: 2 }),
    });
    expect(result.current.arrivals).toEqual([]);
    expect(renderLog.every((entry) => entry.ids.length === 0)).toBe(true);
    expect(renderLog.every((entry) => entry.announcement === "")).toBe(true);

    // Foreign-room/tenant latest_message carrying seq 200 MUST NOT poison watermarks.
    const poisonedRooms = makeRooms("m-foreign", "Cross-room payload", {
      latestMessageSeq: 200,
      latestRoomSeq: 2,
    });
    (
      poisonedRooms[0]!.latest_message as unknown as Record<string, unknown>
    ).room_id = "room-other-foreign";
    rerender({
      activeRoomId: "room-other",
      rooms: poisonedRooms,
    });
    expect(result.current.arrivals).toEqual([]);

    // Real subsequent message m5 (seq 5) MUST still arrive (watermark was NOT poisoned to 200!).
    rerender({
      activeRoomId: "room-other",
      rooms: makeRooms("m5", "Genuine fifth after foreign payload", {
        latestMessageSeq: 5,
        latestRoomSeq: 5,
        unreadCount: 1,
      }),
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m5"]);
    queryClient.clear();
  });
});
