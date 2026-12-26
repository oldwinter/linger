import { describe, expect, it } from "vitest";

import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import { roomMentionNotices } from "./room-mention-notifications";
import { buildAnotherMeTreeModel } from "./side-chat/another-me-channels-lingerx/another-me-tree-model";
import {
  classifyRoomNotificationEventKind,
  deriveSubsessionOriginsByRoomId,
  evaluateSubsessionNotification,
  filterSubsessionActivityNotices,
  isMandatoryBypassSubsessionEvent,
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
    expect(normalizeSubsessionOrigin("agent")).toBe("agent_spawned");
    expect(normalizeSubsessionOrigin("agent_spawned")).toBe("agent_spawned");
    expect(normalizeSubsessionOrigin("AGENT_DELEGATE")).toBe("agent_spawned");
    expect(normalizeSubsessionOrigin("subagent")).toBe("agent_spawned");
    expect(normalizeSubsessionOrigin("user_initiated")).toBe("user_initiated");
    expect(normalizeSubsessionOrigin("manual")).toBe("user_initiated");
    expect(normalizeSubsessionOrigin("")).toBe("unknown");
    expect(normalizeSubsessionOrigin(undefined)).toBe("unknown");
    expect(normalizeSubsessionOrigin("unexpected_token")).toBe("unknown");
    expect(isMandatoryBypassSubsessionEvent("waiting_for_approval")).toBe(true);
    expect(isMandatoryBypassSubsessionEvent("unknown_prompt_kind")).toBe(true);
    expect(isMandatoryBypassSubsessionEvent("completion")).toBe(false);
    expect(isMandatoryBypassSubsessionEvent("failure")).toBe(false);
  });

  it("derives real room/side-chat provenance and classifies approval signals without hardcoding completion", () => {
    const origins = deriveSubsessionOriginsByRoomId({
      anotherMeRoomId: "room_am",
      rooms: [
        makeRoom("room_am", { kind: "direct" }),
        makeRoom("room_thread_agent", {
          created_by: {
            display_name: "Helper",
            id: "actor_agent",
            kind: "agent",
            tenant_id: "ten_1",
          },
          kind: "thread",
          parent_room_id: "room_group",
        }),
        makeRoom("room_group_agent", {
          created_by: {
            display_name: "Helper",
            id: "actor_agent",
            kind: "agent",
            tenant_id: "ten_1",
          },
          kind: "room",
        }),
      ],
      sideChats: [
        {
          created_at: "2026-12-26T08:00:00Z",
          id: "sc_agent",
          run_state: "idle",
          side_chat_of_room_id: "room_am",
          subsession_origin: "agent_spawned",
          tenant_id: "ten_1",
          title: "Agent Side Chat",
          unread_message_count: 1,
          updated_at: "2026-12-26T09:00:00Z",
        },
        {
          created_at: "2026-12-26T08:00:00Z",
          id: "sc_human",
          run_state: "idle",
          side_chat_of_room_id: "room_am",
          subsession_origin: "user_initiated",
          tenant_id: "ten_1",
          title: "Human Side Chat",
          unread_message_count: 1,
          updated_at: "2026-12-26T09:00:00Z",
        },
        {
          created_at: "2026-12-26T08:00:00Z",
          id: "sc_legacy",
          run_state: "idle",
          side_chat_of_room_id: "room_am",
          tenant_id: "ten_1",
          title: "Legacy Server Side Chat",
          unread_message_count: 1,
          updated_at: "2026-12-26T09:00:00Z",
        },
      ],
    });

    expect(origins.get("sc_agent")).toBe("agent_spawned");
    expect(origins.get("sc_human")).toBe("user_initiated");
    expect(origins.get("sc_legacy")).toBe("unknown");
    expect(origins.get("room_am")).toBe("user_initiated");
    expect(origins.get("room_thread_agent")).toBe("agent_spawned");
    expect(origins.get("room_group_agent")).toBe("unknown");

    expect(
      classifyRoomNotificationEventKind({
        needsYouInbox: {
          counts: { needs_you: 1, snoozed: 0, waiting: 0 },
          decisions: [
            {
              card: {
                card_type: "personal_notice",
                decision_id: "dec_1",
                decision_owner: {
                  display_name: "Owner",
                  id: "actor_human",
                  kind: "human",
                },
                intent: "decision_requested",
                kind: "connector_write",
                requester: {
                  display_name: "Helper",
                  id: "actor_agent",
                  kind: "agent",
                },
                status: "pending",
                title: "Approve action",
                version: 1,
              },
              created_at: "2026-12-26T09:00:00Z",
              decision_id: "dec_1",
              message_id: "msg_sc_agent_2",
              room_id: "sc_agent",
              room_kind: "direct",
              room_member_decision_allowed: false,
              room_name: "Agent Side Chat",
              snoozed: false,
            },
          ],
          due_tracking_items: [],
          generated_at: "2026-12-26T09:01:00Z",
          herdr_terminals: [],
          waiting_work_items: [],
        },
        roomId: "sc_agent",
      }),
    ).toBe("approval");

    expect(
      classifyRoomNotificationEventKind({
        roomId: "sc_agent",
        runningTasks: [
          makeRunningTask("task_wait", {
            origin_room_id: "sc_agent",
            status: "waiting_for_approval",
          }),
        ],
      }),
    ).toBe("approval");

    expect(
      classifyRoomNotificationEventKind({
        failedRoomIds: ["sc_agent"],
        roomId: "sc_agent",
      }),
    ).toBe("failure");

    expect(classifyRoomNotificationEventKind({ roomId: "sc_agent" })).toBe(
      "completion",
    );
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
