import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { normalizeRoomBootstrapRecord } from "../bootstrap-normalize";
import { tenantRoomsQueryOptions } from "../bootstrap-queries";
import {
  activityTimestamp,
  buildSidebarSections,
} from "./sidebar-organization";
import { DEFAULT_SIDEBAR_ORGANIZATION } from "./sidebar-organization-storage";

function makeRoom(
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-12-01T00:00:00Z",
    created_by: {
      display_name: "Owner",
      id: "actor-owner",
      kind: "human",
      tenant_id: "ten_qa",
    },
    id: "room-1",
    kind: "room",
    latest_room_seq: 1,
    name: "General",
    read_through_room_seq: 1,
    tenant_id: "ten_qa",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

describe("sidebar-organization and room bootstrap timestamp resilience (#3813 P1-5)", () => {
  it("guards Date.parse against { toString: null } in activityTimestamp and buildSidebarSections", () => {
    const badTimestamp = { toString: null } as unknown as string;
    const roomBadLatest = makeRoom({
      id: "room-bad-latest",
      latest_message: {
        author: {
          display_name: "Owner",
          id: "actor-owner",
          kind: "human",
          tenant_id: "ten_qa",
        },
        created_at: badTimestamp,
        id: "msg-1",
        raw_message: "hello",
        room_seq: 1,
      },
    });
    const roomBadCreated = makeRoom({
      created_at: badTimestamp,
      id: "room-bad-created",
      pinned_at: badTimestamp,
    });

    expect(activityTimestamp(roomBadLatest)).toBe(
      Date.parse("2026-12-01T00:00:00Z"),
    );
    expect(activityTimestamp(roomBadCreated)).toBe(0);

    const sections = buildSidebarSections({
      activeActivityRoomIds: new Set(),
      filterMode: "all",
      organization: DEFAULT_SIDEBAR_ORGANIZATION,
      rooms: [roomBadLatest, roomBadCreated],
      runningRoomIds: new Set(),
      runningTasksByRoom: new Map(),
    });
    expect(
      sections.flatMap((section) => section.rooms).map((r) => r.id),
    ).toEqual(expect.arrayContaining(["room-bad-latest", "room-bad-created"]));
  });

  it("normalizes room latest_message.created_at and room timestamps in tenantRoomsQueryOptions", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const seedRoom = runtime.seed.rooms[0]!;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [
        {
          ...seedRoom,
          archived_at: { toString: null },
          created_at: { toString: null },
          latest_message: {
            author: {
              display_name: { bad: 1 },
              id: "actor-1",
              kind: "human",
              tenant_id: tenantId,
            },
            created_at: { toString: null },
            id: "msg-bad",
            raw_message: { bad: 2 },
            room_seq: 1,
          },
          updated_at: { toString: null },
        },
      ],
      page: { has_more: false },
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const page = await queryClient.fetchQuery(
      tenantRoomsQueryOptions(runtime.client, tenantId),
    );
    const room = page.items[0]!;
    expect(room.created_at).toBe("");
    expect(room.updated_at).toBe("");
    expect(room.archived_at).toBeUndefined();
    expect(room.latest_message?.created_at).toBe("");
    expect(room.latest_message?.raw_message).toBe("");
    expect(room.latest_message?.author.display_name).toBe("actor-1");
    expect(() =>
      Date.parse(room.latest_message?.created_at ?? room.created_at),
    ).not.toThrow();

    const clean = normalizeRoomBootstrapRecord(seedRoom);
    expect(clean).toBe(seedRoom);
  });
});
