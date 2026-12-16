import { describe, expect, it } from "vitest";

import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouHerdrTerminalItem,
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
  countNeedsYouOutsideRoom,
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

function makeDecision(
  decisionId: string,
  roomId: string,
  snoozed = false,
): TeamHubNeedsYouDecisionItem {
  return {
    card: {
      card_type: "personal_notice",
      decision_id: decisionId,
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
    decision_id: decisionId,
    message_id: `msg-${decisionId}`,
    room_id: roomId,
    room_kind: "room",
    room_member_decision_allowed: true,
    room_name: roomId,
    snoozed,
  };
}

function makeTerminal(
  id: string,
  roomId?: string,
  snoozed = false,
): TeamHubNeedsYouHerdrTerminalItem {
  return {
    address: `pane-${id}`,
    computer_id: "comp-1",
    computer_name: "Studio Mac",
    computer_online: true,
    id: `comp-1/${id}`,
    ...(roomId ? { room_id: roomId, room_name: roomId } : {}),
    snoozed,
    status_ms: 1_000,
    turn: 1,
    updated_at: "2026-12-04T10:00:00Z",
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
    decisions: [makeDecision("dec-1", roomId, snoozed)],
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

  it("excludes archived and inactive direct-peer rooms and their child threads from Needs attention and Active runs (#1654)", () => {
    const activeDirect = makeRoom("room-active-bot", {
      direct_peer: {
        display_name: "Active Bot",
        id: "agent-active",
        kind: "agent",
        tenant_id: "tenant-a",
      },
      direct_peer_active: true,
      direct_peer_archived: false,
      kind: "direct",
      name: "Active Bot",
    });
    const archivedPeerDirect = makeRoom("room-archived-peer", {
      direct_peer: {
        display_name: "Archived Bot",
        id: "agent-archived",
        kind: "agent",
        tenant_id: "tenant-a",
      },
      direct_peer_active: false,
      direct_peer_archived: true,
      kind: "direct",
      name: "Archived Bot",
      unread_mention_count: 2,
    });
    const inactivePeerDirect = makeRoom("room-inactive-peer", {
      direct_peer: {
        display_name: "Inactive Bot",
        id: "agent-inactive",
        kind: "agent",
        tenant_id: "tenant-a",
      },
      direct_peer_active: false,
      kind: "direct",
      name: "Inactive Bot",
      unread_mention_count: 1,
    });
    const archivedPeerThread = makeRoom("thread-under-archived-peer", {
      kind: "thread",
      name: "Stale thread",
      parent_room_id: "room-archived-peer",
      root_message_id: "msg-root-stale",
      unread_mention_count: 1,
    });

    const summary = computeActionCenterSummary({
      failedRoomIds: [
        "room-active-bot",
        "room-archived-peer",
        "room-inactive-peer",
        "thread-under-archived-peer",
      ],
      inbox: EMPTY_NEEDS_YOU_INBOX,
      rooms: [
        activeDirect,
        archivedPeerDirect,
        inactivePeerDirect,
        archivedPeerThread,
      ],
      runningRoomIds: [
        "room-archived-peer",
        "room-inactive-peer",
        "thread-under-archived-peer",
      ],
      runningTasks: [],
    });

    expect(summary.attentionEntries.map((entry) => entry.room.id)).toEqual([
      "room-active-bot",
    ]);
    expect(summary.attentionItemCount).toBe(1);
    expect(summary.needsYouCount).toBe(1);
    expect(summary.activeEntries).toEqual([]);
    expect(summary.activeRunCount).toBe(0);
  });
});

describe("countNeedsYouOutsideRoom", () => {
  it("returns summary.needsYouCount unchanged when activeRoomId is undefined or empty", () => {
    const summary = computeActionCenterSummary({
      failedRoomIds: ["room-failed"],
      inbox: {
        ...EMPTY_NEEDS_YOU_INBOX,
        counts: { needs_you: 2, snoozed: 0, waiting: 0 },
        decisions: [makeDecision("dec-1", "room-another-me")],
        herdr_terminals: [makeTerminal("term-1", "room-ops")],
      },
      rooms: [
        makeRoom("room-another-me"),
        makeRoom("room-ops"),
        makeRoom("room-failed"),
        makeRoom("room-mentions", { unread_mention_count: 2 }),
      ],
      runningRoomIds: [],
      runningTasks: [],
    });

    expect(summary.needsYouCount).toBe(4);
    expect(countNeedsYouOutsideRoom(summary, undefined)).toBe(4);
    expect(countNeedsYouOutsideRoom(summary, "")).toBe(4);
  });

  it("filters out active decisions in the currently viewed room while preserving decisions in other rooms", () => {
    const singleSummary = computeActionCenterSummary({
      failedRoomIds: [],
      inbox: makeDecisionInbox("room-another-me"),
      rooms: [makeRoom("room-another-me"), makeRoom("room-getting-started")],
      runningRoomIds: [],
      runningTasks: [],
    });

    expect(singleSummary.needsYouCount).toBe(1);
    expect(countNeedsYouOutsideRoom(singleSummary, "room-another-me")).toBe(0);
    expect(
      countNeedsYouOutsideRoom(singleSummary, "room-getting-started"),
    ).toBe(1);

    const multiSummary = computeActionCenterSummary({
      failedRoomIds: [],
      inbox: {
        ...EMPTY_NEEDS_YOU_INBOX,
        counts: { needs_you: 2, snoozed: 1, waiting: 0 },
        decisions: [
          makeDecision("dec-1", "room-another-me"),
          makeDecision("dec-2", "room-2"),
          makeDecision("dec-snoozed", "room-3", true),
        ],
      },
      rooms: [makeRoom("room-another-me"), makeRoom("room-2")],
      runningRoomIds: [],
      runningTasks: [],
    });

    expect(multiSummary.needsYouCount).toBe(2);
    expect(countNeedsYouOutsideRoom(multiSummary, "room-another-me")).toBe(1);
    expect(countNeedsYouOutsideRoom(multiSummary, "room-2")).toBe(1);
    expect(countNeedsYouOutsideRoom(multiSummary, "room-other")).toBe(2);
  });

  it("filters blocked terminals by room_id and keeps terminals without a room_id counted", () => {
    const summary = computeActionCenterSummary({
      failedRoomIds: [],
      inbox: {
        ...EMPTY_NEEDS_YOU_INBOX,
        counts: { needs_you: 2, snoozed: 0, waiting: 0 },
        herdr_terminals: [
          makeTerminal("term-room", "room-ops"),
          makeTerminal("term-unattached"),
        ],
      },
      rooms: [makeRoom("room-ops"), makeRoom("room-other")],
      runningRoomIds: [],
      runningTasks: [],
    });

    expect(summary.needsYouCount).toBe(2);
    expect(countNeedsYouOutsideRoom(summary, "room-ops")).toBe(1);
    expect(countNeedsYouOutsideRoom(summary, "room-other")).toBe(2);
    expect(countNeedsYouOutsideRoom(summary, undefined)).toBe(2);
  });

  it("filters top-level attention rooms and nested child threads independently", () => {
    const parentQuiet = makeRoom("room-parent-quiet");
    const childFailed = makeRoom("thread-child-failed", {
      kind: "thread",
      parent_room_id: "room-parent-quiet",
      root_message_id: "msg-root-1",
    });
    const parentMentioned = makeRoom("room-parent-mentioned", {
      unread_mention_count: 2,
    });
    const childMentioned = makeRoom("thread-child-mentioned", {
      kind: "thread",
      parent_room_id: "room-parent-mentioned",
      root_message_id: "msg-root-2",
      unread_mention_count: 1,
    });
    const orphanThread = makeRoom("thread-orphan", {
      kind: "thread",
      parent_room_id: "room-missing",
      root_message_id: "msg-root-3",
    });

    const summary = computeActionCenterSummary({
      failedRoomIds: ["thread-child-failed", "thread-orphan"],
      inbox: EMPTY_NEEDS_YOU_INBOX,
      rooms: [
        parentQuiet,
        childFailed,
        parentMentioned,
        childMentioned,
        orphanThread,
      ],
      runningRoomIds: [],
      runningTasks: [],
    });

    // 4 items total:
    // - thread-child-failed (parentQuiet itself has neither failed nor mentions)
    // - room-parent-mentioned (unread mentions)
    // - thread-child-mentioned (unread mentions)
    // - thread-orphan (failed)
    expect(summary.needsYouCount).toBe(4);
    expect(countNeedsYouOutsideRoom(summary, undefined)).toBe(4);
    // Viewing parentQuiet does not hide childFailed, and parentQuiet had no own attention.
    expect(countNeedsYouOutsideRoom(summary, "room-parent-quiet")).toBe(4);
    // Viewing thread-child-failed hides only that child thread.
    expect(countNeedsYouOutsideRoom(summary, "thread-child-failed")).toBe(3);
    // Viewing parentMentioned hides parentMentioned's own mention but keeps childMentioned.
    expect(countNeedsYouOutsideRoom(summary, "room-parent-mentioned")).toBe(3);
    // Viewing childMentioned hides only childMentioned, keeping parentMentioned.
    expect(countNeedsYouOutsideRoom(summary, "thread-child-mentioned")).toBe(3);
    // Viewing orphanThread hides only orphanThread.
    expect(countNeedsYouOutsideRoom(summary, "thread-orphan")).toBe(3);
  });

  it("handles a parent entry whose only attention is a single child thread without double-counting the parent", () => {
    const parentQuiet = makeRoom("room-parent");
    const childMention = makeRoom("thread-only", {
      kind: "thread",
      parent_room_id: "room-parent",
      root_message_id: "msg-root",
      unread_mention_count: 1,
    });

    const summary = computeActionCenterSummary({
      failedRoomIds: [],
      inbox: EMPTY_NEEDS_YOU_INBOX,
      rooms: [parentQuiet, childMention],
      runningRoomIds: [],
      runningTasks: [],
    });

    expect(summary.needsYouCount).toBe(1);
    expect(countNeedsYouOutsideRoom(summary, "room-parent")).toBe(1);
    expect(countNeedsYouOutsideRoom(summary, "room-elsewhere")).toBe(1);
    expect(countNeedsYouOutsideRoom(summary, "thread-only")).toBe(0);
  });

  it("combines decisions, blocked terminals, and attention entries accurately for any active room", () => {
    const summary = computeActionCenterSummary({
      failedRoomIds: ["room-ops"],
      inbox: {
        ...EMPTY_NEEDS_YOU_INBOX,
        counts: { needs_you: 2, snoozed: 0, waiting: 0 },
        decisions: [makeDecision("dec-1", "room-another-me")],
        herdr_terminals: [makeTerminal("term-1", "room-ops")],
      },
      rooms: [
        makeRoom("room-another-me"),
        makeRoom("room-ops"),
        makeRoom("room-design", { unread_mention_count: 1 }),
      ],
      runningRoomIds: [],
      runningTasks: [],
    });

    // room-another-me: 1 decision
    // room-ops: 1 blocked terminal + 1 failed run
    // room-design: 1 unread mention
    expect(summary.needsYouCount).toBe(4);
    expect(countNeedsYouOutsideRoom(summary, "room-another-me")).toBe(3);
    expect(countNeedsYouOutsideRoom(summary, "room-ops")).toBe(2);
    expect(countNeedsYouOutsideRoom(summary, "room-design")).toBe(3);
    expect(countNeedsYouOutsideRoom(summary, "room-other")).toBe(4);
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
