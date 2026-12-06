import { describe, expect, it } from "vitest";

import type {
  TeamHubNeedsYouInbox,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import type { TenantRunningTask } from "../use-room-activity";
import {
  parseActionCenterTab,
  parseDesktopActionCenterPath,
} from "./action-center-events";
import {
  computeActionCenterSummary,
  resolveDefaultActionCenterTab,
} from "./action-center-summary";
import { EMPTY_NEEDS_YOU_INBOX } from "./use-needs-you-inbox";

function makeRoom(
  id: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-12-04T09:00:00Z",
    created_by: {
      display_name: "Jenny",
      id: "actor-jenny",
      kind: "human",
      tenant_id: "tenant-a",
    },
    id,
    kind: "room",
    latest_room_seq: 4,
    name: id,
    read_through_room_seq: 4,
    tenant_id: "tenant-a",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-04T10:00:00Z",
    ...overrides,
  };
}

function makeTask(
  taskId: string,
  originRoomId: string,
  overrides: Partial<TenantRunningTask> = {},
): TenantRunningTask {
  return {
    assignee_agent_id: "actor-codex",
    assignee_name: "Codex",
    origin_room_id: originRoomId,
    started_at: "2026-12-04T10:00:00Z",
    status: "running",
    task_id: taskId,
    title: `Task ${taskId}`,
    work_item_id: taskId,
    ...overrides,
  };
}

function makeDecisionInbox(
  roomId: string,
  snoozed = false,
): TeamHubNeedsYouInbox {
  return {
    ...EMPTY_NEEDS_YOU_INBOX,
    counts: {
      needs_you: snoozed ? 0 : 1,
      snoozed: snoozed ? 1 : 0,
      waiting: 0,
    },
    decisions: [
      {
        card: {
          card_type: "personal_notice",
          decision_id: "dec-1",
          decision_owner: {
            display_name: "Jenny",
            id: "actor-jenny",
            kind: "human",
          },
          intent: "decision_requested",
          kind: "runtime_permission",
          requester: {
            display_name: "Codex",
            id: "actor-codex",
            kind: "agent",
          },
          status: "pending",
          title: "Approve deploy",
          version: 1,
        },
        created_at: "2026-12-04T10:00:00Z",
        decision_id: "dec-1",
        message_id: "msg-1",
        room_id: roomId,
        room_kind: "room",
        room_member_decision_allowed: true,
        room_name: roomId,
        snoozed,
      },
    ],
  };
}

describe("computeActionCenterSummary", () => {
  it("deduplicates unread mentions on rooms that already have an active Needs You decision", () => {
    const summary = computeActionCenterSummary({
      failedRoomIds: [],
      inbox: makeDecisionInbox("room-ops"),
      rooms: [
        makeRoom("room-ops", { unread_mention_count: 3 }),
        makeRoom("room-design", { unread_mention_count: 1 }),
      ],
      runningRoomIds: [],
      runningTasks: [],
    });

    expect(summary.activeDecisions).toHaveLength(1);
    expect(summary.attentionEntries.map((entry) => entry.room.id)).toEqual([
      "room-design",
    ]);
    expect(summary.attentionItemCount).toBe(1);
    expect(summary.needsYouCount).toBe(2);
    expect(summary.defaultTab).toBe("needs-you");
  });

  it("deduplicates active runs for rooms already represented by runningTasks while preserving unrelated running child threads", () => {
    const origin = makeRoom("room-origin", { name: "Release" });
    const specialistDm = makeRoom("room-specialist-dm", {
      kind: "direct",
      name: "Specialist",
    });
    const unrelatedThread = makeRoom("thread-side", {
      kind: "thread",
      name: "Side thread",
      parent_room_id: "room-origin",
      root_message_id: "msg-root-side",
    });
    const standaloneChat = makeRoom("room-chat", { name: "General" });

    const summary = computeActionCenterSummary({
      failedRoomIds: [],
      inbox: EMPTY_NEEDS_YOU_INBOX,
      rooms: [origin, specialistDm, unrelatedThread, standaloneChat],
      runningRoomIds: [
        "room-origin",
        "room-specialist-dm",
        "thread-side",
        "room-chat",
      ],
      runningTasks: [
        makeTask("task-1", "room-origin", {
          assignee_room_id: "room-specialist-dm",
        }),
      ],
    });

    // room-origin and room-specialist-dm are covered by task-1;
    // thread-side (nested under room-origin) and room-chat remain as active runs.
    expect(summary.runningTasks).toHaveLength(1);
    expect(summary.activeRunCount).toBe(2);
    expect(summary.runningCount).toBe(3);
    expect(summary.activeEntries).toEqual([
      { room: origin, roomRunning: false, threads: [unrelatedThread] },
      { room: standaloneChat, roomRunning: true, threads: [] },
    ]);
    expect(summary.defaultTab).toBe("running");
  });
});

describe("resolveDefaultActionCenterTab", () => {
  it("selects the first non-empty tab in priority order needs-you -> running -> waiting -> snoozed", () => {
    expect(
      resolveDefaultActionCenterTab({
        needsYouCount: 1,
        runningCount: 3,
        snoozedCount: 2,
        waitingCount: 2,
      }),
    ).toBe("needs-you");

    expect(
      resolveDefaultActionCenterTab({
        needsYouCount: 0,
        runningCount: 2,
        snoozedCount: 1,
        waitingCount: 3,
      }),
    ).toBe("running");

    expect(
      resolveDefaultActionCenterTab({
        needsYouCount: 0,
        runningCount: 0,
        snoozedCount: 1,
        waitingCount: 2,
      }),
    ).toBe("waiting");

    expect(
      resolveDefaultActionCenterTab({
        needsYouCount: 0,
        runningCount: 0,
        snoozedCount: 2,
        waitingCount: 0,
      }),
    ).toBe("snoozed");

    expect(
      resolveDefaultActionCenterTab({
        needsYouCount: 0,
        runningCount: 0,
        snoozedCount: 0,
        waitingCount: 0,
      }),
    ).toBe("needs-you");
  });
});

describe("action-center event & path parsers", () => {
  it("parses desktop /__action-center paths with optional tab query params", () => {
    expect(parseDesktopActionCenterPath("/__action-center")).toEqual({
      matched: true,
    });
    expect(
      parseDesktopActionCenterPath("/__action-center?tab=running"),
    ).toEqual({
      matched: true,
      tab: "running",
    });
    expect(
      parseDesktopActionCenterPath("/__action-center?tab=needs-you"),
    ).toEqual({
      matched: true,
      tab: "needs-you",
    });
    expect(
      parseDesktopActionCenterPath("/__action-center?tab=invalid"),
    ).toEqual({
      matched: true,
      tab: undefined,
    });
    expect(parseDesktopActionCenterPath("/settings")).toEqual({
      matched: false,
    });
    expect(parseActionCenterTab("waiting")).toBe("waiting");
    expect(parseActionCenterTab("nope")).toBeUndefined();
  });
});
