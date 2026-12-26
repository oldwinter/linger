/**
 * Authoritative Web/Desktop mirror of TeamHub's sub-session notification
 * dispatch policy (`apps/teamhub/internal/notificationprefs/policy.go`).
 *
 * Invariants:
 * 1. Actionable events (`needs_you`, `approval`, `question_card`) ALWAYS bypass
 *    quiet mode across every channel.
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

const AGENT_SPAWNED_ORIGIN_TOKENS = new Set([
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
  event: SubsessionNotificationEventKind,
): boolean {
  return (
    event === "needs_you" || event === "approval" || event === "question_card"
  );
}

export function evaluateSubsessionNotification(
  origin: SubsessionOrigin,
  event: SubsessionNotificationEventKind,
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

export interface SubsessionTaskSortable {
  readonly status?: string | null;
  readonly started_at?: string | null;
  readonly task_id?: string | null;
}

/**
 * Pins background sub-tasks / sub-assistants waiting for user approval ahead
 * of ordinary running background tasks while preserving deterministic order
 * within each tier.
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
