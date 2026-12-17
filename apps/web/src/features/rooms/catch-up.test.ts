import { describe, expect, it } from "vitest";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import {
  beginCatchUp,
  buildCatchUpEntries,
  catchUpAttention,
  catchUpNote,
  filterCatchUpEntries,
  sortCatchUpEntries,
} from "./catch-up";

function room(
  id: string,
  unreadMessages: number,
  unreadMentions = 0,
  extras: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-07-24T09:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-northstar",
    },
    id,
    kind: "room",
    latest_room_seq: 4,
    name: id,
    read_through_room_seq: unreadMessages ? 1 : 4,
    tenant_id: "tenant-northstar",
    unread_mention_count: unreadMentions,
    unread_message_count: unreadMessages,
    updated_at: "2026-07-24T10:00:00Z",
    ...extras,
  };
}

describe("catch-up walk", () => {
  it("keeps chats with new messages or mentions and skips threads", () => {
    const walk = beginCatchUp([
      room("room-quiet", 0),
      room("room-notes", 2, 0, {
        latest_message: {
          author: {
            display_name: "Mina",
            id: "actor-mina",
            kind: "human",
            tenant_id: "tenant-northstar",
          },
          created_at: "2026-07-24T10:00:00Z",
          id: "message-1",
          raw_message: "**Ship** the brief",
          room_seq: 4,
        },
      }),
      room("room-thread", 3, 0, { kind: "thread", name: "A thread" }),
      room("room-mention", 0, 1, {
        direct_peer: {
          display_name: "Another Me",
          id: "actor-me",
          kind: "agent",
          tenant_id: "tenant-northstar",
        },
        kind: "direct",
        name: "Another Me Chat",
      }),
    ]);

    expect(walk).toEqual({
      index: 0,
      rooms: [
        {
          id: "room-notes",
          name: "room-notes",
          preview: "Ship the brief",
          unreadMentions: 0,
          unreadMessages: 2,
        },
        {
          id: "room-mention",
          name: "Another Me",
          preview: "",
          unreadMentions: 1,
          unreadMessages: 0,
        },
      ],
    });
    expect(catchUpAttention(walk.rooms[0]!)).toBe(
      "2 new messages when you started",
    );
    expect(catchUpAttention(walk.rooms[1]!)).toBe("1 mention when you started");
  });

  it("names messages and mentions together", () => {
    expect(
      catchUpAttention({
        id: "room-both",
        name: "Launch",
        preview: "",
        unreadMentions: 2,
        unreadMessages: 1,
      }),
    ).toBe("1 new message and 2 mentions when you started");
  });

  it("writes the finished walk as a pocket block", () => {
    expect(
      catchUpNote([
        {
          id: "room-notes",
          name: "Notes",
          preview: "Ship the brief",
          unreadMentions: 0,
          unreadMessages: 2,
        },
        {
          id: "room-quiet",
          name: "Launch",
          preview: "",
          unreadMentions: 0,
          unreadMessages: 1,
        },
      ]),
    ).toBe("Caught up\n\n- Notes: Ship the brief\n- Launch");
    expect(catchUpNote([])).toBe("");
  });

  it("excludes left rooms and prioritizes mentions and approvals over ordinary unread", () => {
    const leftRoom = room("room-left", 4, 0, { participation: "left" });
    const normal = room("room-normal", 2, 0, {
      updated_at: "2026-07-24T11:00:00Z",
    });
    const mention = room("room-mention", 1, 1, {
      updated_at: "2026-07-24T09:00:00Z",
    });
    const waiting = room("room-approval", 1, 0, {
      kind: "direct",
      updated_at: "2026-07-24T08:00:00Z",
    });

    const walk = beginCatchUp([leftRoom, normal, mention, waiting]);
    expect(walk.rooms.map((item) => item.id)).toEqual([
      "room-normal",
      "room-mention",
      "room-approval",
    ]);

    const liveById = new Map(
      [normal, mention, waiting].map((item) => [item.id, item] as const),
    );
    const entries = buildCatchUpEntries(
      walk.rooms,
      liveById,
      new Set(),
      new Map([
        [
          "room-approval",
          [
            {
              assignee_agent_id: "actor-codex",
              origin_room_id: "room-approval",
              started_at: "2026-07-24T08:00:00Z",
              status: "waiting_for_approval",
              task_id: "task-approve",
              title: "Deploy check",
              work_item_id: "wi-1",
            },
          ],
        ],
      ]),
      new Set(),
    );

    expect(
      sortCatchUpEntries(entries, "priority").map((item) => item.frozen.id),
    ).toEqual(["room-approval", "room-mention", "room-normal"]);
    expect(
      filterCatchUpEntries(entries, "mentions").map((item) => item.frozen.id),
    ).toEqual(["room-mention"]);
    expect(
      filterCatchUpEntries(entries, "direct").map((item) => item.frozen.id),
    ).toEqual(["room-approval"]);
  });

  it("excludes archived or inactive direct-peer helper rooms even when stale unreads remain (#1771)", () => {
    const archivedPeer = room("dm-archived-helper", 5, 2, {
      direct_peer: {
        display_name: "Archived Helper",
        id: "actor-archived-helper",
        kind: "agent",
        tenant_id: "tenant-northstar",
      },
      direct_peer_active: true,
      direct_peer_archived: true,
      kind: "direct",
      name: "Archived Helper",
    });
    const inactivePeer = room("dm-inactive-helper", 3, 1, {
      direct_peer: {
        display_name: "Inactive Helper",
        id: "actor-inactive-helper",
        kind: "agent",
        tenant_id: "tenant-northstar",
      },
      direct_peer_active: false,
      kind: "direct",
      name: "Inactive Helper",
    });
    const activePeer = room("dm-active-helper", 2, 0, {
      direct_peer: {
        display_name: "Active Helper",
        id: "actor-active-helper",
        kind: "agent",
        tenant_id: "tenant-northstar",
      },
      direct_peer_active: true,
      direct_peer_archived: false,
      kind: "direct",
      name: "Active Helper",
    });

    const walk = beginCatchUp([archivedPeer, inactivePeer, activePeer]);
    expect(walk.rooms.map((item) => item.id)).toEqual(["dm-active-helper"]);
  });

  it("tolerates Go JSON null raw_message, author, and display_name fields (#999)", () => {
    const nullRawMessageRoom = room("room-null-raw", 2, 0, {
      latest_message: {
        author: null as unknown as NonNullable<
          TeamHubRoomListItem["latest_message"]
        >["author"],
        created_at: "2026-07-24T10:00:00Z",
        id: "msg-null-raw",
        raw_message: null as unknown as string,
        room_seq: 4,
      },
      name: null as unknown as string,
    });
    const nullPeerNameRoom = room("room-null-peer", 1, 0, {
      direct_peer: {
        display_name: null as unknown as string,
        id: "actor-peer",
        kind: "agent",
        tenant_id: "tenant-northstar",
      },
      kind: "direct",
      name: "Fallback Room Name",
    });

    const walk = beginCatchUp([
      null as unknown as TeamHubRoomListItem,
      nullRawMessageRoom,
      nullPeerNameRoom,
    ]);
    expect(walk.rooms).toEqual([
      {
        id: "room-null-raw",
        name: "room-null-raw",
        preview: "",
        unreadMentions: 0,
        unreadMessages: 2,
      },
      {
        id: "room-null-peer",
        name: "Fallback Room Name",
        preview: "",
        unreadMentions: 0,
        unreadMessages: 1,
      },
    ]);
  });
});
