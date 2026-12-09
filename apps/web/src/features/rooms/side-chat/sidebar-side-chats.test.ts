// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";

import type { TeamHubSideChatSummary } from "@/features/teamhub/teamhub-types";

import {
  filterVisibleSideChats,
  indexActiveSideChats,
  readCollapsedSideChatParents,
  resolveParentActivityIso,
  summarizeParentSideChats,
  writeCollapsedSideChatParents,
} from "./sidebar-side-chats";

function makeSideChat(
  overrides: Partial<TeamHubSideChatSummary> = {},
): TeamHubSideChatSummary {
  return {
    created_at: "2026-12-09T08:00:00Z",
    id: "room_sc_1",
    run_state: "idle",
    side_chat_of_room_id: "room_dm_1",
    tenant_id: "tenant_1",
    title: "Side branch",
    unread_message_count: 0,
    updated_at: "2026-12-09T09:00:00Z",
    ...overrides,
  };
}

describe("sidebar-side-chats", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  it("indexes only active Side Chats grouped by parent and sorted newest first", () => {
    const older = makeSideChat({
      id: "sc_old",
      updated_at: "2026-12-09T09:00:00Z",
    });
    const newer = makeSideChat({
      id: "sc_new",
      latest_message: {
        author: {
          display_name: "Codex",
          id: "actor_agent",
          kind: "agent",
          tenant_id: "tenant_1",
        },
        created_at: "2026-12-09T11:30:00Z",
        id: "msg_1",
        raw_message: "Done",
        room_seq: 3,
      },
      updated_at: "2026-12-09T10:00:00Z",
    });
    const archived = makeSideChat({
      archived_at: "2026-12-09T11:50:00Z",
      id: "sc_arch",
    });
    const stealthBtw = makeSideChat({
      id: "sc_btw",
      side_chat_kind: "btw",
      memory_excluded: true,
      mute_notifications: true,
    });

    const index = indexActiveSideChats([older, archived, stealthBtw, newer]);
    expect(
      index.byParentRoomId.get("room_dm_1")?.map((item) => item.id),
    ).toEqual(["sc_new", "sc_old"]);
    expect(index.parentBySideChatId.get("sc_new")).toBe("room_dm_1");
    expect(index.parentBySideChatId.has("sc_arch")).toBe(false);
    expect(index.parentBySideChatId.has("sc_btw")).toBe(false);
  });

  it("summarizes unread, running, failed, active, and freshest child timestamp", () => {
    const sc1 = makeSideChat({
      id: "sc_1",
      run_state: "running",
      unread_message_count: 2,
      updated_at: "2026-12-09T10:00:00Z",
    });
    const sc2 = makeSideChat({
      id: "sc_2",
      unread_message_count: 1,
      updated_at: "2026-12-09T11:15:00Z",
    });

    const rollup = summarizeParentSideChats({
      activeRoomId: "sc_2",
      failedRoomIds: new Set(["sc_2"]),
      runningRoomIds: new Set(),
      sideChats: [sc1, sc2],
    });

    expect(rollup).toEqual({
      activeCount: 2,
      hasActiveChild: true,
      hasFailedChild: true,
      hasRunningChild: true,
      latestActivityIso: "2026-12-09T11:15:00Z",
      latestActivityMs: Date.parse("2026-12-09T11:15:00Z"),
      unreadCount: 3,
    });
  });

  it("surfaces fresher child activity on the parent row only while collapsed", () => {
    const rollup = summarizeParentSideChats({
      failedRoomIds: new Set(),
      runningRoomIds: new Set(),
      sideChats: [makeSideChat({ updated_at: "2026-12-09T11:40:00Z" })],
    });

    expect(
      resolveParentActivityIso({
        collapsed: false,
        homeLatestMessageIso: "2026-12-09T09:00:00Z",
        rollup,
      }),
    ).toBe("2026-12-09T09:00:00Z");

    expect(
      resolveParentActivityIso({
        collapsed: true,
        homeLatestMessageIso: "2026-12-09T09:00:00Z",
        rollup,
      }),
    ).toBe("2026-12-09T11:40:00Z");
  });

  it("filters Side Chats for unread and running modes while keeping active child", () => {
    const idleRead = makeSideChat({ id: "sc_idle" });
    const unread = makeSideChat({ id: "sc_unread", unread_message_count: 3 });
    const running = makeSideChat({ id: "sc_run", run_state: "running" });

    expect(
      filterVisibleSideChats({
        mode: "unread",
        runningRoomIds: new Set(),
        sideChats: [idleRead, unread, running],
      }).map((item) => item.id),
    ).toEqual(["sc_unread"]);

    expect(
      filterVisibleSideChats({
        activeRoomId: "sc_idle",
        mode: "running",
        runningRoomIds: new Set(),
        sideChats: [idleRead, unread, running],
      }).map((item) => item.id),
    ).toEqual(["sc_idle", "sc_run"]);
  });

  it("persists collapsed parent IDs in sessionStorage and clears when empty", () => {
    writeCollapsedSideChatParents("tenant_1", new Set(["room_dm_1"]));
    expect([...readCollapsedSideChatParents("tenant_1")]).toEqual([
      "room_dm_1",
    ]);

    writeCollapsedSideChatParents("tenant_1", new Set());
    expect([...readCollapsedSideChatParents("tenant_1")]).toEqual([]);
  });
});
