import { describe, expect, it } from "vitest";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import {
  filterSubsessionActivityNotices,
  roomMentionNotices,
} from "./room-mention-notifications";
import { buildAnotherMeTreeModel } from "./side-chat/another-me-channels-lingerx/another-me-tree-model";
import {
  evaluateSubsessionNotification,
  normalizeSubsessionOrigin,
  sortSubsessionTasksApprovalFirst,
  type SubsessionNotificationEventKind,
  type SubsessionOrigin,
} from "./subsession-notification-policy";
import type { TenantRunningTask } from "./use-room-activity";

const ORIGINS: readonly SubsessionOrigin[] = [
  "agent_spawned",
  "user_initiated",
  "unknown",
];

const EVENTS: readonly SubsessionNotificationEventKind[] = [
  "completion",
  "failure",
  "needs_you",
  "approval",
  "question_card",
];

function makeRoom(
  id: string,
  overrides: Partial<TeamHubRoomListItem> = {},
): TeamHubRoomListItem {
  return {
    created_at: "2026-12-26T08:00:00Z",
    created_by: {
      display_name: "Owner",
      id: "actor_human",
      kind: "human",
      tenant_id: "ten_1",
    },
    id,
    kind: "room",
    latest_message: {
      author: {
        display_name: "Assistant",
        id: "actor_agent",
        kind: "agent",
        tenant_id: "ten_1",
      },
      created_at: "2026-12-26T09:00:00Z",
      id: `msg_${id}_2`,
      raw_message: "Finished background analysis",
      room_seq: 2,
    },
    latest_room_seq: 2,
    name: `Room ${id}`,
    read_through_room_seq: 1,
    tenant_id: "ten_1",
    unread_mention_count: 1,
    unread_message_count: 1,
    updated_at: "2026-12-26T09:00:00Z",
    ...overrides,
  };
}

function makeRunningTask(
  taskId: string,
  overrides: Partial<TenantRunningTask> = {},
): TenantRunningTask {
  return {
    assignee_agent_id: "actor_agent",
    assignee_name: "Helper",
    origin_room_id: "room_main",
    started_at: "2026-12-26T08:00:00Z",
    status: "running",
    task_id: taskId,
    title: `Task ${taskId}`,
    work_item_id: `wi_${taskId}`,
    ...overrides,
  };
}

describe("subsession notification policy matrix", () => {
  it("evaluates every origin x event x setting combination consistently and always keeps history", () => {
    for (const origin of ORIGINS) {
      for (const event of EVENTS) {
        for (const enabled of [false, true]) {
          const decision = evaluateSubsessionNotification(
            origin,
            event,
            enabled,
          );
          expect(decision.recordHistory).toBe(true);
          expect(decision.notify).toBe(!decision.suppress);

          const shouldSuppress =
            origin === "agent_spawned" &&
            (event === "completion" || event === "failure") &&
            !enabled;
          expect(decision.suppress).toBe(shouldSuppress);

          if (
            event === "needs_you" ||
            event === "approval" ||
            event === "question_card"
          ) {
            expect(decision.reason).toBe("mandatory_bypass_actionable");
          }
        }
      }
    }
  });

  it("normalizes known tokens and fails open to unknown for unrecognized provenance", () => {
    expect(normalizeSubsessionOrigin("agent_spawned")).toBe("agent_spawned");
    expect(normalizeSubsessionOrigin("AGENT_DELEGATE")).toBe("agent_spawned");
    expect(normalizeSubsessionOrigin("subagent")).toBe("agent_spawned");
    expect(normalizeSubsessionOrigin("user_initiated")).toBe("user_initiated");
    expect(normalizeSubsessionOrigin("manual")).toBe("user_initiated");
    expect(normalizeSubsessionOrigin("")).toBe("unknown");
    expect(normalizeSubsessionOrigin(undefined)).toBe("unknown");
    expect(normalizeSubsessionOrigin("unexpected_token")).toBe("unknown");
  });

  it("applies the same quiet/bypass/fail-open matrix to room mentions and activity notices", () => {
    const rooms = [
      makeRoom("sub_agent"),
      makeRoom("sub_user"),
      makeRoom("sub_unknown"),
    ];
    const seen = new Map<string, string | null>([
      ["sub_agent", "msg_sub_agent_1"],
      ["sub_user", "msg_sub_user_1"],
      ["sub_unknown", "msg_sub_unknown_1"],
    ]);
    const origins = new Map<string, SubsessionOrigin>([
      ["sub_agent", "agent_spawned"],
      ["sub_user", "user_initiated"],
      ["sub_unknown", "unknown"],
    ]);

    const defaultOff = roomMentionNotices(rooms, undefined, seen, new Set(), {
      subsessionCompletionNotifications: false,
      subsessionOriginsByRoomId: origins,
    });
    expect(defaultOff.map((n) => n.roomId)).toEqual([
      "sub_user",
      "sub_unknown",
    ]);

    const optedInOn = roomMentionNotices(rooms, undefined, seen, new Set(), {
      subsessionCompletionNotifications: true,
      subsessionOriginsByRoomId: origins,
    });
    expect(optedInOn.map((n) => n.roomId)).toEqual([
      "sub_agent",
      "sub_user",
      "sub_unknown",
    ]);

    const candidates = [
      {
        body: "Background summary ready",
        eventKind: "completion" as const,
        id: "n_complete",
        origin: "agent_spawned" as const,
        title: "Sub-task finished",
      },
      {
        body: "Background step failed",
        eventKind: "failure" as const,
        id: "n_fail",
        origin: "agent_spawned" as const,
        title: "Sub-task failed",
      },
      {
        body: "Approve database update?",
        eventKind: "approval" as const,
        id: "n_approval",
        origin: "agent_spawned" as const,
        title: "Approval needed",
      },
      {
        body: "Which format do you prefer?",
        eventKind: "question_card" as const,
        id: "n_question",
        origin: "agent_spawned" as const,
        title: "Question",
      },
      {
        body: "Your side chat finished",
        eventKind: "completion" as const,
        id: "n_user",
        origin: "user_initiated" as const,
        title: "Side chat",
      },
      {
        body: "Unknown origin finished",
        eventKind: "completion" as const,
        id: "n_unknown",
        origin: "unknown" as const,
        title: "Task",
      },
    ];

    expect(
      filterSubsessionActivityNotices(candidates, false).map((item) => item.id),
    ).toEqual(["n_approval", "n_question", "n_user", "n_unknown"]);
    expect(
      filterSubsessionActivityNotices(candidates, true).map((item) => item.id),
    ).toEqual([
      "n_complete",
      "n_fail",
      "n_approval",
      "n_question",
      "n_user",
      "n_unknown",
    ]);
  });

  it("pins waiting_for_approval sub-assistants above ordinary running tasks in sub-session lists", () => {
    const runningOlder = makeRunningTask("task_running_1", {
      started_at: "2026-12-26T08:00:00Z",
      status: "running",
      title: "Indexing docs",
    });
    const waitingNewer = makeRunningTask("task_approval_1", {
      started_at: "2026-12-26T08:15:00Z",
      status: "waiting_for_approval",
      title: "Approve email send",
    });
    const runningNewest = makeRunningTask("task_running_2", {
      started_at: "2026-12-26T08:20:00Z",
      status: "running",
      title: "Drafting weekly summary",
    });

    const sorted = sortSubsessionTasksApprovalFirst([
      runningOlder,
      runningNewest,
      waitingNewer,
    ]);
    expect(sorted.map((task) => task.task_id)).toEqual([
      "task_approval_1",
      "task_running_1",
      "task_running_2",
    ]);

    const treeModel = buildAnotherMeTreeModel({
      channelRooms: [],
      failedRoomIds: new Set(),
      filterMode: "all",
      runningRoomIds: new Set(),
      runningTasks: [runningOlder, runningNewest, waitingNewer],
      sideChats: [],
      threads: [],
    });
    expect(treeModel.visibleRunningTasks.map((task) => task.task_id)).toEqual([
      "task_approval_1",
      "task_running_1",
      "task_running_2",
    ]);
  });
});
