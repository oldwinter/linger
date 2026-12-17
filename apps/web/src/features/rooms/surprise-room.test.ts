import { describe, expect, it } from "vitest";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import {
  baseSurprisePool,
  buildRiffleFrames,
  chooseSurprise,
  filterSurpriseRoomsByMode,
  nextSurprisePick,
  roomsToSpin,
  surpriseRoomTitle,
} from "./surprise-room";
import { DAY_MS } from "./room-deck/room-deck-reasons";

function room(
  id: string,
  name: string,
  kind: TeamHubRoomListItem["kind"] = "room",
): TeamHubRoomListItem {
  return {
    created_at: "2026-11-01T00:00:00Z",
    created_by: {
      display_name: "Jenny Bin",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    id,
    kind,
    latest_room_seq: 1,
    name,
    read_through_room_seq: 1,
    tenant_id: "tenant-northstar",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-11-01T00:00:00Z",
  };
}

describe("surprise me", () => {
  const rooms = [
    room("thread", "A thread", "thread"),
    room("zeta", "zeta"),
    {
      ...room("codex", "Chat", "direct"),
      direct_peer: {
        display_name: "Codex",
        id: "actor-codex",
        kind: "agent" as const,
        tenant_id: "tenant-northstar",
      },
    },
  ];

  it("lands on a room and leaves threads, archived rooms, archived/inactive direct peers, and left rooms out (#1771)", () => {
    const withInactive = [
      ...rooms,
      {
        ...room("archived", "Archived room"),
        archived_at: "2026-11-02T00:00:00Z",
      },
      {
        ...room("archived-helper", "Archived Helper DM", "direct"),
        direct_peer: {
          display_name: "Archived Helper",
          id: "actor-archived-helper",
          kind: "agent" as const,
          tenant_id: "tenant-northstar",
        },
        direct_peer_active: true,
        direct_peer_archived: true,
      },
      {
        ...room("inactive-helper", "Inactive Helper DM", "direct"),
        direct_peer: {
          display_name: "Inactive Helper",
          id: "actor-inactive-helper",
          kind: "agent" as const,
          tenant_id: "tenant-northstar",
        },
        direct_peer_active: false,
      },
      { ...room("left", "Left room"), participation: "left" as const },
    ];
    expect(roomsToSpin(withInactive).map(surpriseRoomTitle)).toEqual([
      "Codex",
      "zeta",
    ]);
    expect(chooseSurprise(withInactive, () => 0)?.id).toBe("codex");
    expect(chooseSurprise(withInactive, () => 0.99)?.id).toBe("zeta");
    expect(
      chooseSurprise([room("only", "Only thread", "thread")], () => 0),
    ).toBeUndefined();
    expect(baseSurprisePool(withInactive).map((item) => item.id)).toEqual([
      "codex",
      "zeta",
    ]);
  });

  it("filters modes, excludes snoozed/skipped/channels, avoids back-to-back repeats, and hides target from riffle frames", () => {
    const nowMs = Date.parse("2026-12-13T12:00:00Z");
    const active = {
      ...room("active", "Active"),
      unread_message_count: 2,
      updated_at: new Date(nowMs - 1_000).toISOString(),
    };
    const oldDust = {
      ...room("old", "Old Research"),
      latest_room_seq: 18,
      updated_at: new Date(nowMs - 20 * DAY_MS).toISOString(),
    };
    const pinned = {
      ...room("pinned", "Core Project"),
      pinned_at: "2026-12-01T00:00:00Z",
    };
    const wechat = {
      ...room("wechat", "WeChat Sync"),
      channel: "wechat" as const,
    };
    const agentDm = {
      ...room("codex", "Chat", "direct"),
      direct_peer: {
        display_name: "Codex",
        id: "actor-codex",
        kind: "agent" as const,
        tenant_id: "tenant-northstar",
      },
    };
    const all = [active, oldDust, pinned, wechat, agentDm];

    const pool = baseSurprisePool(all, {
      excludeChannels: true,
      skippedIds: new Set(["pinned"]),
    });
    expect(pool.map((item) => item.id)).toEqual(["active", "codex", "old"]);

    expect(
      filterSurpriseRoomsByMode(pool, "active", { nowMs }).map((r) => r.id),
    ).toEqual(["active"]);
    expect(
      filterSurpriseRoomsByMode(pool, "revisit", { nowMs }).map((r) => r.id),
    ).toEqual(["old"]);
    expect(
      filterSurpriseRoomsByMode(pool, "agents", { nowMs }).map((r) => r.id),
    ).toEqual(["codex"]);

    // Exhausts round without repeating, then rolls over without immediate repeat.
    const first = nextSurprisePick(pool, [], "all", { nowMs }, () => 0)!;
    const second = nextSurprisePick(
      pool,
      first.seenIds,
      "all",
      { nowMs },
      () => 0,
    )!;
    const third = nextSurprisePick(
      pool,
      second.seenIds,
      "all",
      { nowMs },
      () => 0,
    )!;
    expect(new Set([first.room.id, second.room.id, third.room.id]).size).toBe(
      3,
    );
    const rollover = nextSurprisePick(
      pool,
      third.seenIds,
      "all",
      { nowMs },
      () => 0,
    )!;
    expect(rollover.room.id).not.toBe(third.room.id);

    // Riffle frames must never spoil target on frame 0.
    const frames = buildRiffleFrames(pool, first.room, 6, () => 0);
    expect(frames).toHaveLength(6);
    expect(frames.every((frame) => frame.id !== first.room.id)).toBe(true);
  });
});
