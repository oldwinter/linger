import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouInbox,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { formatDateTime } from "@/lib/date-format";

export type AgentSidebarGroupId =
  | "needs_you"
  | "in_progress"
  | "waiting"
  | "planned"
  | "closed";

export type AgentSidebarStatusFilter = "all" | AgentSidebarGroupId;

export type AgentSidebarSnoozePreset = "later_today" | "tomorrow" | "next_week";

export interface AgentSidebarFilterState {
  query: string;
  showSnoozed: boolean;
  status: AgentSidebarStatusFilter;
}

export const DEFAULT_AGENT_SIDEBAR_FILTER: AgentSidebarFilterState = {
  query: "",
  showSnoozed: true,
  status: "all",
};

export const AGENT_SIDEBAR_GROUP_ORDER: readonly AgentSidebarGroupId[] = [
  "needs_you",
  "in_progress",
  "waiting",
  "planned",
  "closed",
] as const;

export interface AgentSidebarEntry {
  decisions: readonly TeamHubNeedsYouDecisionItem[];
  group: AgentSidebarGroupId;
  id: string;
  item: TeamHubWorkItem;
  snoozed: boolean;
  snoozedUntil: string | null;
}

export interface AgentSidebarGroupedItems {
  all: readonly AgentSidebarEntry[];
  counts: Record<AgentSidebarGroupId, number>;
  groups: Record<AgentSidebarGroupId, readonly AgentSidebarEntry[]>;
  maxNumberChars: number;
  snoozedCount: number;
  unattachedDecisions: readonly TeamHubNeedsYouDecisionItem[];
}

export {
  readAgentTaskSidebarPinned,
  writeAgentTaskSidebarPinned,
} from "./agent-task-sidebar-storage";

export function isAgentSidebarFilterActive(
  filter: AgentSidebarFilterState,
): boolean {
  return (
    filter.status !== "all" ||
    !filter.showSnoozed ||
    filter.query.trim().length > 0
  );
}

/**
 * Computes a future ISO timestamp for Orca-style snooze presets:
 * - later_today: 18:00 today, or +3h rounded up to next hour if already >= 17:00
 * - tomorrow: 09:00 tomorrow
 * - next_week: 09:00 seven days from now
 */
export function computeAgentSidebarSnoozeUntil(
  preset: AgentSidebarSnoozePreset,
  now: Date = new Date(),
): string {
  const target = new Date(now.getTime());
  if (preset === "later_today") {
    if (target.getHours() < 17) {
      target.setHours(18, 0, 0, 0);
    } else {
      target.setHours(
        target.getHours() + 3 + (target.getMinutes() > 0 ? 1 : 0),
        0,
        0,
        0,
      );
    }
    return target.toISOString();
  }
  if (preset === "tomorrow") {
    target.setDate(target.getDate() + 1);
    target.setHours(9, 0, 0, 0);
    if (target.getTime() <= now.getTime()) {
      target.setTime(now.getTime() + 24 * 60 * 60 * 1000);
    }
    return target.toISOString();
  }
  target.setDate(target.getDate() + 7);
  target.setHours(9, 0, 0, 0);
  return target.toISOString();
}

export function resolveSnoozeDeadline(
  item: TeamHubWorkItem,
  inboxEntrySnoozedUntil: string | undefined,
  nowMs: number,
): string | null {
  const candidates = [item.snoozed_until, inboxEntrySnoozedUntil].filter(
    (value): value is string => Boolean(value),
  );
  let latestMs = 0;
  let latestIso: string | null = null;
  for (const iso of candidates) {
    const parsed = Date.parse(iso);
    if (!Number.isNaN(parsed) && parsed > nowMs && parsed > latestMs) {
      latestMs = parsed;
      latestIso = iso;
    }
  }
  return latestIso;
}

export function classifyAgentSidebarGroup(
  item: TeamHubWorkItem,
  hasPendingDecision: boolean,
): AgentSidebarGroupId {
  if (item.state === "resolved") return "closed";
  if (
    hasPendingDecision ||
    item.task_execution?.status === "waiting_for_approval"
  ) {
    return "needs_you";
  }
  if (
    item.state === "in_progress" ||
    item.task_execution?.status === "running"
  ) {
    return "in_progress";
  }
  if (item.state === "waiting") return "waiting";
  return "planned";
}

function decisionMatchesAgentOrRoom(
  decision: TeamHubNeedsYouDecisionItem,
  roomId: string,
  agentActorId: string | undefined,
  workItemIds: ReadonlySet<string>,
): boolean {
  if (decision.card.status !== "pending") return false;
  if (
    decision.alter_ego_task_id &&
    workItemIds.has(decision.alter_ego_task_id)
  ) {
    return true;
  }
  if (decision.room_id === roomId || decision.parent_room_id === roomId) {
    return true;
  }
  if (agentActorId && decision.card.requester.id === agentActorId) {
    return true;
  }
  return false;
}

function entryActivityTimestamp(entry: AgentSidebarEntry): number {
  const parsed = Date.parse(entry.item.updated_at || entry.item.created_at);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function matchesSearchQuery(item: TeamHubWorkItem, rawQuery: string): boolean {
  const trimmed = rawQuery.trim().toLowerCase();
  if (!trimmed) return true;
  const normalizedNumber = `#${item.number}`;
  if (
    normalizedNumber.includes(trimmed) ||
    String(item.number).includes(trimmed.replace(/^#/u, ""))
  ) {
    return true;
  }
  if (
    typeof item.title === "string" &&
    item.title.toLowerCase().includes(trimmed)
  )
    return true;
  if (item.wait_reason?.toLowerCase().includes(trimmed)) return true;
  if (item.goal_title?.toLowerCase().includes(trimmed)) return true;
  return false;
}

/**
 * Merges Room/Agent Work Items with Needs You inbox decisions and snooze state,
 * applies status/snooze/search filters, and groups rows in Orca priority order:
 * Needs you -> In progress -> Waiting -> Planned -> Closed.
 */
export function buildAgentSidebarGroups({
  agentActorId,
  filter,
  inbox,
  items,
  nowMs,
  roomId,
}: {
  agentActorId?: string;
  filter: AgentSidebarFilterState;
  inbox?: TeamHubNeedsYouInbox;
  items: readonly TeamHubWorkItem[];
  nowMs: number;
  roomId: string;
}): AgentSidebarGroupedItems {
  const visibleItems = Array.isArray(items)
    ? items.filter(
        (item): item is TeamHubWorkItem =>
          Boolean(item && typeof item === "object") && !item.archived_at,
      )
    : [];
  const workItemIds = new Set(visibleItems.map((item) => item.id));

  const relevantDecisions = (
    Array.isArray(inbox?.decisions) ? inbox.decisions : []
  ).filter(
    (decision) =>
      Boolean(decision && typeof decision === "object" && decision.card) &&
      decisionMatchesAgentOrRoom(decision, roomId, agentActorId, workItemIds),
  );
  const decisionsById = new Map(
    relevantDecisions.map((decision) => [decision.decision_id, decision]),
  );

  const inboxSnoozeByWorkItemId = new Map<string, string>();
  const inboxPendingDecisionsByWorkItemId = new Map<
    string,
    TeamHubNeedsYouDecisionItem[]
  >();
  for (const waitingEntry of Array.isArray(inbox?.waiting_work_items)
    ? inbox.waiting_work_items
    : []) {
    if (!waitingEntry?.work_item) continue;
    const wiId = waitingEntry.work_item.id;
    if (waitingEntry.work_item.snoozed_until) {
      inboxSnoozeByWorkItemId.set(wiId, waitingEntry.work_item.snoozed_until);
    }
    const matchedDecisions: TeamHubNeedsYouDecisionItem[] = [];
    for (const decisionId of Array.isArray(waitingEntry.pending_decision_ids)
      ? waitingEntry.pending_decision_ids
      : []) {
      const found = decisionsById.get(decisionId);
      if (found) matchedDecisions.push(found);
    }
    if (matchedDecisions.length > 0) {
      inboxPendingDecisionsByWorkItemId.set(wiId, matchedDecisions);
    }
  }

  const attachedDecisionIds = new Set<string>();
  const rawEntries: AgentSidebarEntry[] = visibleItems.map((item) => {
    const decisionMap = new Map<string, TeamHubNeedsYouDecisionItem>();
    for (const decision of inboxPendingDecisionsByWorkItemId.get(item.id) ??
      []) {
      decisionMap.set(decision.decision_id, decision);
    }
    for (const decision of relevantDecisions) {
      if (
        decision.alter_ego_task_id === item.id ||
        (item.work_room_id && decision.room_id === item.work_room_id)
      ) {
        decisionMap.set(decision.decision_id, decision);
      }
    }
    const decisions = [...decisionMap.values()];
    for (const decision of decisions) {
      attachedDecisionIds.add(decision.decision_id);
    }
    const snoozedUntil =
      item.state === "resolved"
        ? null
        : resolveSnoozeDeadline(
            item,
            inboxSnoozeByWorkItemId.get(item.id),
            nowMs,
          );
    const group = classifyAgentSidebarGroup(item, decisions.length > 0);
    return {
      decisions,
      group,
      id: item.id,
      item,
      snoozed: snoozedUntil !== null,
      snoozedUntil,
    };
  });

  const unattachedDecisions = relevantDecisions.filter(
    (decision) =>
      !attachedDecisionIds.has(decision.decision_id) &&
      (filter.showSnoozed || !decision.snoozed),
  );

  const counts: Record<AgentSidebarGroupId, number> = {
    needs_you: unattachedDecisions.length,
    in_progress: 0,
    waiting: 0,
    planned: 0,
    closed: 0,
  };
  let snoozedCount = 0;
  for (const entry of rawEntries) {
    counts[entry.group] += 1;
    if (entry.snoozed) snoozedCount += 1;
  }

  const filtered = rawEntries.filter((entry) => {
    if (filter.status !== "all" && entry.group !== filter.status) return false;
    if (!filter.showSnoozed && entry.snoozed) return false;
    if (!matchesSearchQuery(entry.item, filter.query)) return false;
    return true;
  });

  const grouped: Record<AgentSidebarGroupId, AgentSidebarEntry[]> = {
    needs_you: [],
    in_progress: [],
    waiting: [],
    planned: [],
    closed: [],
  };

  for (const entry of filtered) {
    grouped[entry.group].push(entry);
  }

  for (const groupId of AGENT_SIDEBAR_GROUP_ORDER) {
    grouped[groupId].sort((left, right) => {
      // Unsnoozed items rise above snoozed items within the same section.
      if (left.snoozed !== right.snoozed) {
        return left.snoozed ? 1 : -1;
      }
      const timeDiff =
        entryActivityTimestamp(right) - entryActivityTimestamp(left);
      if (timeDiff !== 0) return timeDiff;
      return right.item.number - left.item.number;
    });
  }

  const orderedAll = AGENT_SIDEBAR_GROUP_ORDER.flatMap(
    (groupId) => grouped[groupId],
  );
  const maxNumberChars = orderedAll.reduce(
    (max, entry) => Math.max(max, `#${entry.item.number}`.length),
    3,
  );

  const filteredUnattachedDecisions =
    filter.status !== "all" && filter.status !== "needs_you"
      ? []
      : unattachedDecisions.filter((decision) => {
          const trimmed = filter.query.trim().toLowerCase();
          if (!trimmed) return true;
          return (
            decision.card.title.toLowerCase().includes(trimmed) ||
            decision.room_name.toLowerCase().includes(trimmed)
          );
        });

  return {
    all: orderedAll,
    counts,
    groups: grouped,
    maxNumberChars,
    snoozedCount,
    unattachedDecisions: filteredUnattachedDecisions,
  };
}

/**
 * Formats a timestamp into Orca's compact tabular relative format:
 * "1m", "4m", "23m", "1h", "2d", or short calendar date ("Dec 5").
 */
export function formatCompactRelativeTime(
  iso: string | undefined,
  nowMs: number,
  locale: string,
): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "";
  const diffMs = Math.max(0, nowMs - parsed);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  return formatDateTime(iso, { month: "short", day: "numeric" }, locale);
}

/** Formats a future snooze or next-run timestamp concisely. */
export function formatCompactFutureTime(
  iso: string,
  nowMs: number,
  locale: string,
): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  const target = new Date(parsed);
  const now = new Date(nowMs);
  if (target.toDateString() === now.toDateString()) {
    return formatDateTime(iso, { hour: "numeric", minute: "2-digit" }, locale);
  }
  const diffDays = Math.round((parsed - nowMs) / 86_400_000);
  if (diffDays <= 6) {
    return formatDateTime(
      iso,
      { weekday: "short", hour: "numeric", minute: "2-digit" },
      locale,
    );
  }
  return formatDateTime(iso, { month: "short", day: "numeric" }, locale);
}

/** Extracts a concise single-line subtitle for the Agent header. */
export function extractFirstLineSummary(
  text: string | undefined,
): string | null {
  if (!text) return null;
  for (const rawLine of text.split(/\r?\n/u)) {
    const cleaned = markdownPlainText(rawLine.trim().replace(/^#+\s*/u, ""));
    if (cleaned.length > 0) return cleaned;
  }
  return null;
}
