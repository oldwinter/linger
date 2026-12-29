// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import {
  anotherMeArrival,
  MAX_VISIBLE_ANOTHER_ME_ARRIVALS,
  mergeAnotherMeArrivals,
  useAnotherMeArrival,
  type AnotherMeArrival,
  type AnotherMeArrivalInput,
} from "./another-me-arrived";
import { writeQuietUntil } from "./another-me-quiet";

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
});

afterEach(() => {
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
