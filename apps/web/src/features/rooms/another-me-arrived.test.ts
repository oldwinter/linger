// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubRoomEvent,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import {
  anotherMeArrival,
  clearBatchedRoomCreatedMessages,
  MAX_VISIBLE_ANOTHER_ME_ARRIVALS,
  mergeAnotherMeArrivals,
  useAnotherMeArrival,
  type AnotherMeArrival,
  type AnotherMeArrivalInput,
} from "./another-me-arrived";
import { writeQuietUntil } from "./another-me-quiet";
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

function makeRooms(
  messageId: string,
  rawMessage: string,
  authorId = "actor-me",
): TeamHubRoomListItem[] {
  return [
    {
      id: "room-me",
      kind: "direct",
      latest_message: {
        author: {
          display_name: "Another Me",
          handle: "another-me",
          id: authorId,
          kind: "agent",
          tenant_id: "tenant-1",
        },
        created_at: "2026-11-15T10:00:00Z",
        id: messageId,
        raw_message: rawMessage,
        room_seq: 1,
      },
      latest_room_seq: 1,
      name: "Another Me",
      read_through_room_seq: 0,
      tenant_id: "tenant-1",
      unread_mention_count: 0,
      unread_message_count: 1,
      updated_at: "2026-11-15T10:00:00Z",
      created_at: "2026-11-15T09:00:00Z",
      created_by: {
        display_name: "Owner",
        handle: "owner",
        id: "actor-owner",
        kind: "human",
        tenant_id: "tenant-1",
      },
    } as TeamHubRoomListItem,
  ];
}

beforeEach(() => {
  localStorage.clear();
  clearBatchedRoomCreatedMessages();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
  clearBatchedRoomCreatedMessages();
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

describe("mergeAnotherMeArrivals", () => {
  const item = (id: string, text = `Message ${id}`): AnotherMeArrival => ({
    actorId: "actor-me",
    messageId: id,
    name: "Another Me",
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
        }),
      {
        initialProps: {
          accountId: "account-a",
          activeRoomId: "room-other",
          rooms: makeRooms("m0", "Baseline message"),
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
      rooms: makeRooms("m1", "First arrival"),
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m1"]);

    // Second consecutive arrival stacks on top of first.
    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m2", "Second arrival"),
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
      "m2",
      "m1",
    ]);

    // Dismissing only m2 keeps m1 visible and does not resurrect m2.
    act(() => {
      result.current.dismiss("m2");
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual(["m1"]);

    // Third arrival stacks above m1.
    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m3", "Third arrival"),
    });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
      "m3",
      "m1",
    ]);

    // Entering Another Me's room clears arrivals and updates seen baseline.
    rerender({
      accountId: "account-a",
      activeRoomId: "room-me",
      rooms: makeRooms("m3", "Third arrival"),
    });
    expect(result.current.arrivals).toEqual([]);

    // Leaving Another Me's room again does not replay m3.
    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m3", "Third arrival"),
    });
    expect(result.current.arrivals).toEqual([]);

    // New arrival m4 & m5 can be cleared together via dismissAll (used in bottom banner mode).
    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m4", "Fourth arrival"),
    });
    rerender({
      accountId: "account-a",
      activeRoomId: "room-other",
      rooms: makeRooms("m5", "Fifth arrival"),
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

  it("hides arrivals while Another Me quiet hold is active", () => {
    const { rerender, result } = renderHook(
      ({ rooms }: { rooms: TeamHubRoomListItem[] }) =>
        useAnotherMeArrival({
          accountId: "account-quiet",
          activeRoomId: "room-other",
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          rooms,
        }),
      {
        initialProps: {
          rooms: makeRooms("m0", "Baseline"),
        },
      },
    );

    rerender({ rooms: makeRooms("m1", "New alert") });
    expect(result.current.arrivals).toHaveLength(1);

    act(() => {
      writeQuietUntil("account-quiet", Date.now() + 60_000);
    });
    expect(result.current.arrivals).toEqual([]);

    act(() => {
      writeQuietUntil("account-quiet", undefined);
    });
    expect(result.current.arrivals).toHaveLength(1);
  });
});

function makeCreatedSignal(
  id: string,
  rawMessage: string,
  seq: number,
  authorId = "actor-me",
) {
  const event = {
    event_id: `ev-${id}-${seq}`,
    event_type: "message.created",
    occurred_at: "2026-11-15T10:00:00Z",
    payload: {
      kind: "message.created",
      message: {
        attachments: [],
        author: {
          display_name: "Another Me",
          handle: "another-me",
          id: authorId,
          kind: "agent",
          tenant_id: "tenant-1",
        },
        created_at: "2026-11-15T10:00:00Z",
        id,
        message_kind: "conversation",
        raw_message: rawMessage,
        room_id: "room-me",
        segments: [{ content: rawMessage, type: "text" }],
        tenant_id: "tenant-1",
      },
    },
    room_id: "room-me",
    room_seq: seq,
    tenant_id: "tenant-1",
  } as unknown as TeamHubRoomEvent;
  return { event, type: "room.event" as const };
}

describe("useAnotherMeArrival with 60ms event-sync coalescing", () => {
  it("retains 2 arrivals within one 60ms batch even when the room list only refreshes latest_message", async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const batcher = createTeamHubEventSignalBatcher(queryClient);

    const { rerender, result } = renderHook(
      ({ rooms }: { rooms: TeamHubRoomListItem[] }) =>
        useAnotherMeArrival({
          accountId: "account-batch-2",
          activeRoomId: "room-other",
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          rooms,
          tenantId: "tenant-1",
        }),
      { initialProps: { rooms: makeRooms("m0", "Baseline") } },
    );
    expect(result.current.arrivals).toEqual([]);

    act(() => {
      batcher.enqueue(makeCreatedSignal("b2-1", "First in 60ms batch", 10));
      batcher.enqueue(makeCreatedSignal("b2-2", "Second in 60ms batch", 11));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(EVENT_SIGNAL_BATCH_WINDOW_MS + 5);
    });

    // Simulate the single coalesced room-list fetch carrying only the final latest_message.
    rerender({ rooms: makeRooms("b2-2", "Second in 60ms batch") });

    expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
      "b2-2",
      "b2-1",
    ]);
    // Coalescing stays intact (one invalidation for tenantRooms, no extra fetches).
    const roomListInvalidations = invalidateSpy.mock.calls.filter(
      ([filters]) =>
        JSON.stringify(filters?.queryKey) ===
        JSON.stringify(["teamhub", "tenant-1", "rooms"]),
    );
    expect(roomListInvalidations).toHaveLength(1);

    batcher.dispose();
    queryClient.clear();
  });

  it("retains all 3 arrivals within one 60ms batch in newest-first order", async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient();
    const batcher = createTeamHubEventSignalBatcher(queryClient);

    const { rerender, result } = renderHook(
      ({ rooms }: { rooms: TeamHubRoomListItem[] }) =>
        useAnotherMeArrival({
          accountId: "account-batch-3",
          activeRoomId: "room-other",
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          rooms,
          tenantId: "tenant-1",
        }),
      { initialProps: { rooms: makeRooms("m0", "Baseline") } },
    );

    act(() => {
      batcher.enqueue(makeCreatedSignal("b3-1", "Batch item 1", 20));
      batcher.enqueue(makeCreatedSignal("b3-2", "Batch item 2", 21));
      batcher.enqueue(makeCreatedSignal("b3-3", "Batch item 3", 22));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(EVENT_SIGNAL_BATCH_WINDOW_MS + 5);
    });

    rerender({ rooms: makeRooms("b3-3", "Batch item 3") });
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
      "b3-3",
      "b3-2",
      "b3-1",
    ]);

    batcher.dispose();
    queryClient.clear();
  });

  it("deduplicates by ID and caps at the latest 3 when more than 3 arrive in one 60ms batch", async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient();
    const batcher = createTeamHubEventSignalBatcher(queryClient);

    const { rerender, result } = renderHook(
      ({ rooms }: { rooms: TeamHubRoomListItem[] }) =>
        useAnotherMeArrival({
          accountId: "account-batch-5",
          activeRoomId: "room-other",
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          rooms,
          tenantId: "tenant-1",
        }),
      { initialProps: { rooms: makeRooms("m0", "Baseline") } },
    );

    act(() => {
      batcher.enqueue(makeCreatedSignal("b5-1", "Item 1", 30));
      batcher.enqueue(makeCreatedSignal("b5-2", "Item 2", 31));
      batcher.enqueue(makeCreatedSignal("b5-2", "Item 2 dup", 31));
      batcher.enqueue(makeCreatedSignal("b5-3", "Item 3", 32));
      batcher.enqueue(makeCreatedSignal("b5-4", "Item 4", 33));
      batcher.enqueue(makeCreatedSignal("b5-5", "Item 5", 34));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(EVENT_SIGNAL_BATCH_WINDOW_MS + 5);
    });

    rerender({ rooms: makeRooms("b5-5", "Item 5") });
    expect(result.current.arrivals).toHaveLength(
      MAX_VISIBLE_ANOTHER_ME_ARRIVALS,
    );
    expect(result.current.arrivals.map((a) => a.messageId)).toEqual([
      "b5-5",
      "b5-4",
      "b5-3",
    ]);

    batcher.dispose();
    queryClient.clear();
  });

  it("preserves in-room read and quiet-hold semantics for batched events", async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient();
    const batcher = createTeamHubEventSignalBatcher(queryClient);

    const { rerender, result } = renderHook(
      ({
        activeRoomId,
        rooms,
      }: {
        activeRoomId: string;
        rooms: TeamHubRoomListItem[];
      }) =>
        useAnotherMeArrival({
          accountId: "account-batch-quiet",
          activeRoomId,
          agentActorId: "actor-me",
          anotherMeRoomId: "room-me",
          rooms,
          tenantId: "tenant-1",
        }),
      {
        initialProps: {
          activeRoomId: "room-me",
          rooms: makeRooms("m0", "Baseline"),
        },
      },
    );

    // Events arriving while already reading Another Me's room stay silent and do
    // not replay after leaving the room.
    act(() => {
      batcher.enqueue(makeCreatedSignal("inroom-1", "Seen in room 1", 40));
      batcher.enqueue(makeCreatedSignal("inroom-2", "Seen in room 2", 41));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EVENT_SIGNAL_BATCH_WINDOW_MS + 5);
    });
    expect(result.current.arrivals).toEqual([]);

    rerender({
      activeRoomId: "room-other",
      rooms: makeRooms("m0", "Baseline"),
    });
    expect(result.current.arrivals).toEqual([]);

    // Events arriving while quiet hold is active do not surface.
    act(() => {
      writeQuietUntil("account-batch-quiet", Date.now() + 60_000);
      batcher.enqueue(makeCreatedSignal("held-1", "Held 1", 42));
      batcher.enqueue(makeCreatedSignal("held-2", "Held 2", 43));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(EVENT_SIGNAL_BATCH_WINDOW_MS + 5);
    });
    expect(result.current.arrivals).toEqual([]);

    batcher.dispose();
    queryClient.clear();
  });
});
