import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouInbox,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";

import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";

export type HandoffAttemptStatus =
  | "completed"
  | "failed"
  | "needs_decision"
  | "external_action";

export interface HandoffAttempt {
  detail: string;
  decisionIds: readonly string[];
  goalKey: string;
  goalTitle: string;
  id: string;
  occurredAt: string;
  roomId?: string;
  status: HandoffAttemptStatus;
  title: string;
  workItemId?: string;
  externalLinks: readonly {
    label: string;
    url?: string;
  }[];
}

export interface HandoffGoal {
  attempts: readonly HandoffAttempt[];
  key: string;
  latestAt: string;
  title: string;
}

export interface HandoffBrief {
  goals: readonly HandoffGoal[];
  sinceMs: number;
  totals: Record<HandoffAttemptStatus, number>;
}

const EMPTY_TOTALS: Record<HandoffAttemptStatus, number> = {
  completed: 0,
  failed: 0,
  needs_decision: 0,
  external_action: 0,
};

function timestampMs(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function goalForWorkItem(item: TeamHubWorkItem): {
  key: string;
  title: string;
} {
  const goalTitle = item.goal_title?.trim();
  if (item.goal_id && goalTitle) return { key: item.goal_id, title: goalTitle };
  if (item.goal_id) return { key: item.goal_id, title: `Goal ${item.goal_id}` };
  return { key: `work-item:${item.id}`, title: item.title };
}

function statusForWorkItem(
  item: TeamHubWorkItem,
  decisions: readonly TeamHubNeedsYouDecisionItem[],
  runningTask: TenantRunningTask | undefined,
): HandoffAttemptStatus {
  if (item.resolution === "failed") {
    return "failed";
  }
  if (item.state === "resolved" && item.resolution === "completed") {
    return "completed";
  }
  if (
    decisions.length > 0 ||
    item.task_execution?.status === "waiting_for_approval" ||
    runningTask?.status === "waiting_for_approval"
  ) {
    return "needs_decision";
  }
  return "external_action";
}

function externalLinksForWorkItem(
  item: TeamHubWorkItem,
): HandoffAttempt["externalLinks"] {
  const links = Array.isArray(item.external_links) ? item.external_links : [];
  const deliverables = Array.isArray(item.deliverables)
    ? item.deliverables
    : [];
  return [
    ...links.map((link) => ({ label: link.label, url: link.url })),
    ...deliverables.map((deliverable) => ({
      label: deliverable.label,
      url: deliverable.ref,
    })),
  ].filter((link) => link.label.trim().length > 0);
}

function decisionForWorkItem(
  item: TeamHubWorkItem,
  decisions: readonly TeamHubNeedsYouDecisionItem[],
): readonly TeamHubNeedsYouDecisionItem[] {
  return decisions.filter(
    (decision) =>
      decision.alter_ego_task_id === item.id ||
      decision.card?.decision_id === item.id,
  );
}

function isUnresolved(status: HandoffAttemptStatus): boolean {
  return status !== "completed";
}

function addAttempt(
  groups: Map<string, HandoffAttempt[]>,
  attempt: HandoffAttempt,
) {
  const group = groups.get(attempt.goalKey);
  if (group) group.push(attempt);
  else groups.set(attempt.goalKey, [attempt]);
}

/**
 * Projects the current Activity Center snapshot into a local, read-only
 * handoff brief. Unresolved attempts are retained when they predate the
 * selected window so a handoff cannot silently lose pending work.
 */
export function buildHandoffBrief({
  failedRooms = [],
  inbox,
  runningTasks = [],
  sinceMs,
  workItems = [],
}: {
  failedRooms?: readonly TenantFailedRoomRun[];
  inbox: TeamHubNeedsYouInbox;
  runningTasks?: readonly TenantRunningTask[];
  sinceMs: number;
  workItems?: readonly TeamHubWorkItem[];
}): HandoffBrief {
  const groups = new Map<string, HandoffAttempt[]>();
  const decisions = Array.isArray(inbox.decisions) ? inbox.decisions : [];
  const tasksByWorkItem = new Map(
    runningTasks
      .filter((task) => Boolean(task?.work_item_id))
      .map((task) => [task.work_item_id, task] as const),
  );
  const representedDecisionIds = new Set<string>();
  const representedRunIds = new Set<string>();

  for (const item of workItems) {
    if (!item?.id) continue;
    const itemDecisions = decisionForWorkItem(item, decisions);
    const status = statusForWorkItem(
      item,
      itemDecisions,
      tasksByWorkItem.get(item.id),
    );
    const occurredAt = item.updated_at || item.created_at;
    if (timestampMs(occurredAt) < sinceMs && !isUnresolved(status)) continue;
    for (const decision of itemDecisions)
      representedDecisionIds.add(decision.decision_id);
    const goal = goalForWorkItem(item);
    addAttempt(groups, {
      decisionIds: itemDecisions.map((decision) => decision.decision_id),
      detail:
        item.task_execution?.status === "waiting_for_approval"
          ? "Task is waiting for your approval."
          : item.wait_reason ||
            tasksByWorkItem.get(item.id)?.latest_summary ||
            item.description ||
            "Activity recorded in the workspace.",
      externalLinks: externalLinksForWorkItem(item),
      goalKey: goal.key,
      goalTitle: goal.title,
      id: `work-item:${item.id}`,
      occurredAt,
      roomId: item.origin_room_id || item.work_room_id,
      status,
      title: item.title,
      workItemId: item.id,
    });
  }

  for (const task of runningTasks) {
    if (!task?.task_id || task.work_item_id) continue;
    const occurredAt = task.started_at;
    const status: HandoffAttemptStatus =
      task.status === "waiting_for_approval"
        ? "needs_decision"
        : "external_action";
    if (timestampMs(occurredAt) < sinceMs && !isUnresolved(status)) continue;
    const goalTitle = task.title.trim() || "Background task";
    addAttempt(groups, {
      decisionIds: [],
      detail: task.latest_summary || "Background task is still in progress.",
      externalLinks: [],
      goalKey: `task:${task.task_id}`,
      goalTitle,
      id: `task:${task.task_id}`,
      occurredAt,
      roomId: task.origin_room_id,
      status,
      title: task.title,
    });
  }

  for (const decision of decisions) {
    if (
      !decision?.decision_id ||
      representedDecisionIds.has(decision.decision_id)
    )
      continue;
    const occurredAt = decision.created_at;
    if (timestampMs(occurredAt) < sinceMs) continue;
    const goalTitle =
      decision.card?.title || decision.room_name || "Pending decision";
    addAttempt(groups, {
      decisionIds: [decision.decision_id],
      detail: decision.card?.title || "Approval is waiting for your decision.",
      externalLinks: [],
      goalKey: `decision:${decision.decision_id}`,
      goalTitle,
      id: `decision:${decision.decision_id}`,
      occurredAt,
      roomId: decision.room_id,
      status: "needs_decision",
      title: decision.card?.title || "Pending decision",
    });
  }

  for (const failed of failedRooms) {
    if (!failed?.run_id || representedRunIds.has(failed.run_id)) continue;
    representedRunIds.add(failed.run_id);
    const occurredAt = failed.failed_at;
    if (timestampMs(occurredAt) < sinceMs) continue;
    const goalTitle =
      failed.visibility_title || failed.agent_display_name || "Failed run";
    addAttempt(groups, {
      decisionIds: [],
      detail:
        failed.failure?.detail ||
        failed.latest_activity ||
        "The run failed before completion.",
      externalLinks: [],
      goalKey: `run:${failed.run_id}`,
      goalTitle,
      id: `run:${failed.run_id}`,
      occurredAt,
      roomId: failed.status_room_id || failed.room_id,
      status: "failed",
      title: `${goalTitle} failed`,
    });
  }

  const totals = { ...EMPTY_TOTALS };
  const goals = [...groups.entries()]
    .map(([key, attempts]) => {
      const sortedAttempts = [...attempts].sort(
        (left, right) =>
          timestampMs(right.occurredAt) - timestampMs(left.occurredAt),
      );
      for (const attempt of sortedAttempts) totals[attempt.status] += 1;
      return {
        attempts: sortedAttempts,
        key,
        latestAt: sortedAttempts[0]?.occurredAt ?? "",
        title: sortedAttempts[0]?.goalTitle ?? key,
      } satisfies HandoffGoal;
    })
    .sort(
      (left, right) => timestampMs(right.latestAt) - timestampMs(left.latestAt),
    );

  return { goals, sinceMs, totals };
}

export function buildHandoffDraft(brief: HandoffBrief): string {
  const lines = ["Handoff brief", "", "Activity grouped by goal", ""];
  for (const goal of brief.goals) {
    lines.push(`- ${goal.title}`);
    for (const attempt of goal.attempts) {
      lines.push(
        `  - [${attempt.status.replaceAll("_", " ")}] ${attempt.title}: ${attempt.detail}`,
      );
    }
  }
  if (brief.goals.length === 0)
    lines.push("No activity found in the selected window.");
  return lines.join("\n");
}

export function formatHandoffLocalDate(date: Date): string {
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}
