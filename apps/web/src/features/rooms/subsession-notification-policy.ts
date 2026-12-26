import type {
  TeamHubNeedsYouInbox,
  TeamHubRoomListItem,
  TeamHubSideChatSummary,
} from "@/features/teamhub/teamhub-types";

import type { TenantRunningTask } from "./use-room-activity";

/**
 * Authoritative Web/Desktop mirror of TeamHub's sub-session notification
 * dispatch policy (`apps/teamhub/internal/notificationprefs/policy.go`).
 *
 * Invariants:
 * 1. Actionable events (`needs_you`, `approval`, `question_card`, and any
 *    unrecognized event kind) ALWAYS bypass quiet mode across every channel.
 * 2. `user_initiated` and `unknown` origins fail open and are never silenced.
 * 3. Only explicitly `agent_spawned` ordinary completion or failure notices are
 *    silenced when `subsessionCompletionNotifications` is false (default).
 * 4. `recordHistory` is always true so quiet runs stay inspectable in history.
 */

export type SubsessionOrigin = "agent_spawned" | "user_initiated" | "unknown";

export type SubsessionNotificationEventKind =
  | "completion"
  | "failure"
  | "needs_you"
  | "approval"
  | "question_card";

export type SubsessionNotificationPolicyReason =
  | "mandatory_bypass_actionable"
  | "quiet_agent_subsession"
  | "subsession_notifications_enabled"
  | "user_initiated_always_notify"
  | "fail_open_unknown_origin";

export interface SubsessionNotificationDecision {
  readonly notify: boolean;
  readonly suppress: boolean;
  readonly recordHistory: true;
  readonly reason: SubsessionNotificationPolicyReason;
}

export interface SubsessionActivityNoticeCandidate {
  readonly eventKind: SubsessionNotificationEventKind | (string & {});
  readonly origin: SubsessionOrigin;
}

const AGENT_SPAWNED_ORIGIN_TOKENS = new Set([
  "agent",
  "agent_spawned",
  "agent_delegate",
  "agent_delegated",
  "delegated_task",
  "agent_dispatch",
  "subagent",
  "subsession",
  "background_subsession",
]);

const USER_INITIATED_ORIGIN_TOKENS = new Set([
  "user_initiated",
  "user",
  "human",
  "human_initiated",
  "manual",
  "interactive",
]);

export function normalizeSubsessionOrigin(
  raw: string | null | undefined,
): SubsessionOrigin {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (AGENT_SPAWNED_ORIGIN_TOKENS.has(normalized)) {
    return "agent_spawned";
  }
  if (USER_INITIATED_ORIGIN_TOKENS.has(normalized)) {
    return "user_initiated";
  }
  return "unknown";
}

export function isMandatoryBypassSubsessionEvent(
  event: SubsessionNotificationEventKind | (string & {}),
): boolean {
  if (event === "completion" || event === "failure") {
    return false;
  }
  // Actionable events (`needs_you`, `approval`, `question_card`,
  // `waiting_for_approval`) and any unrecognized event kind fail open so
  // critical prompts are never suppressed.
  return true;
}

export function evaluateSubsessionNotification(
  origin: SubsessionOrigin,
  event: SubsessionNotificationEventKind | (string & {}),
  subsessionCompletionNotifications: boolean,
): SubsessionNotificationDecision {
  if (isMandatoryBypassSubsessionEvent(event)) {
    return {
      notify: true,
      recordHistory: true,
      reason: "mandatory_bypass_actionable",
      suppress: false,
    };
  }
  if (origin === "user_initiated") {
    return {
      notify: true,
      recordHistory: true,
      reason: "user_initiated_always_notify",
      suppress: false,
    };
  }
  if (origin === "agent_spawned") {
    if (subsessionCompletionNotifications) {
      return {
        notify: true,
        recordHistory: true,
        reason: "subsession_notifications_enabled",
        suppress: false,
      };
    }
    return {
      notify: false,
      recordHistory: true,
      reason: "quiet_agent_subsession",
      suppress: true,
    };
  }
  return {
    notify: true,
    recordHistory: true,
    reason: "fail_open_unknown_origin",
    suppress: false,
  };
}

/**
 * Filters notification candidates through the single cross-channel policy used
 * across Room mentions, Needs You alerts, and Another Me / Side Chat notices:
 * approvals, Needs You items, question cards, and unknown event kinds always
 * bypass; user-initiated and unknown origins fail open; only explicitly
 * `agent_spawned` ordinary completion/failure notices stay quiet by default.
 */
export function filterSubsessionActivityNotices<
  T extends SubsessionActivityNoticeCandidate,
>(candidates: readonly T[], subsessionCompletionNotifications: boolean): T[] {
  return candidates.filter(
    (candidate) =>
      evaluateSubsessionNotification(
        candidate.origin,
        candidate.eventKind,
        subsessionCompletionNotifications,
      ).notify,
  );
}

/**
 * Derives a room-ID -> SubsessionOrigin provenance map from live TeamHub Room
 * and Side Chat metadata. Side Chats use server-stamped `subsession_origin`
 * (failing open to `unknown` on older servers); top-level Direct Rooms and
 * Another Me's primary chat are always `user_initiated`; agent-created Threads
 * carry `agent_spawned`; ambiguous or missing provenance fails open to
 * `unknown`.
 */
export function deriveSubsessionOriginsByRoomId({
  anotherMeRoomId,
  rooms,
  sideChats,
}: {
  readonly anotherMeRoomId?: string;
  readonly rooms?: readonly TeamHubRoomListItem[];
  readonly sideChats?: readonly TeamHubSideChatSummary[];
}): Map<string, SubsessionOrigin> {
  const origins = new Map<string, SubsessionOrigin>();
  if (Array.isArray(sideChats)) {
    for (const sideChat of sideChats) {
      if (!sideChat?.id) continue;
      origins.set(
        sideChat.id,
        normalizeSubsessionOrigin(sideChat.subsession_origin),
      );
    }
  }
  if (Array.isArray(rooms)) {
    for (const room of rooms) {
      if (!room?.id || origins.has(room.id)) continue;
      if (anotherMeRoomId && room.id === anotherMeRoomId) {
        origins.set(room.id, "user_initiated");
        continue;
      }
      if (room.kind === "thread") {
        if (room.created_by?.kind === "agent") {
          origins.set(room.id, "agent_spawned");
        } else if (room.created_by?.kind === "human") {
          origins.set(room.id, "user_initiated");
        } else {
          origins.set(room.id, "unknown");
        }
        continue;
      }
      if (room.kind === "direct" || room.created_by?.kind === "human") {
        origins.set(room.id, "user_initiated");
        continue;
      }
      origins.set(room.id, "unknown");
    }
  }
  return origins;
}

/**
 * Classifies a room notification event strictly from structured TeamHub
 * signals (pending Decision/Question cards, blocked terminals,
 * waiting-for-approval tasks, failed runs), never from prose matching and
 * never allowing an approval/Needs You signal to collapse into `completion`.
 */
export function classifyRoomNotificationEventKind({
  failedRoomIds,
  messageId,
  needsYouInbox,
  roomId,
  runningTasks,
}: {
  readonly failedRoomIds?: readonly string[];
  readonly messageId?: string;
  readonly needsYouInbox?: TeamHubNeedsYouInbox | null;
  readonly roomId: string;
  readonly runningTasks?: readonly TenantRunningTask[];
}): SubsessionNotificationEventKind {
  const decisions = Array.isArray(needsYouInbox?.decisions)
    ? needsYouInbox.decisions
    : [];
  for (const decision of decisions) {
    if (!decision || decision.snoozed || decision.card?.status !== "pending") {
      continue;
    }
    const matchesMessage =
      Boolean(messageId) && decision.message_id === messageId;
    const matchesRoom = decision.room_id === roomId;
    if (matchesMessage || matchesRoom) {
      return decision.card.kind === "question" ? "question_card" : "approval";
    }
  }

  const terminals = Array.isArray(needsYouInbox?.herdr_terminals)
    ? needsYouInbox.herdr_terminals
    : [];
  for (const terminal of terminals) {
    if (!terminal || terminal.snoozed) continue;
    if (terminal.room_id === roomId) {
      return "approval";
    }
  }

  if (Array.isArray(runningTasks)) {
    for (const task of runningTasks) {
      if (!task || task.status !== "waiting_for_approval") continue;
      if (task.origin_room_id === roomId || task.assignee_room_id === roomId) {
        return "approval";
      }
    }
  }

  if (Array.isArray(failedRoomIds) && failedRoomIds.includes(roomId)) {
    return "failure";
  }

  return "completion";
}

export interface SubsessionTaskSortable {
  readonly status?: string | null;
  readonly started_at?: string | null;
  readonly task_id?: string | null;
}

/**
 * Pins background sub-tasks / sub-assistants waiting for user approval ahead
 * of ordinary running tasks while preserving deterministic order within each
 * tier.
 */
export function sortSubsessionTasksApprovalFirst<
  T extends SubsessionTaskSortable,
>(tasks: readonly T[]): T[] {
  return tasks
    .map((task, index) => ({
      index,
      startedAt: task.started_at ? Date.parse(task.started_at) : Number.NaN,
      task,
      waitingApproval: task.status === "waiting_for_approval" ? 0 : 1,
    }))
    .sort((left, right) => {
      if (left.waitingApproval !== right.waitingApproval) {
        return left.waitingApproval - right.waitingApproval;
      }
      if (
        Number.isFinite(left.startedAt) &&
        Number.isFinite(right.startedAt) &&
        left.startedAt !== right.startedAt
      ) {
        return left.startedAt - right.startedAt;
      }
      return left.index - right.index;
    })
    .map(({ task }) => task);
}
