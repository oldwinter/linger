import { translate, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import {
  createWorkItemDashboardFilters,
  workItemDashboardFiltersSearch,
} from "./work-item-dashboard-filters";
import {
  createWorkItemDashboardSort,
  workItemDashboardSortSearch,
} from "./work-item-sort";
import { workItemsMessages as m } from "./work-items.messages";

const stateMessage: Record<string, Message<string>> = {
  in_progress: m.pairStateInProgress,
  open: m.pairStateOpen,
  resolved: m.pairStateResolved,
  waiting: m.pairStateWaiting,
};

const priorityMessage: Record<string, Message<string>> = {
  high: m.pairPriorityHigh,
  low: m.pairPriorityLow,
  medium: m.pairPriorityMedium,
  urgent: m.pairPriorityUrgent,
};

/** The fields the side-by-side reading compares. Display only. */
export interface WorkItemPairFacts {
  priority: string;
  /** Whether a room is doing this work. */
  room: boolean;
  state: string;
  title: string;
}

/** Route state carried between the Dashboard and Side-by-Side comparison. */
export interface WorkItemPairNavigationState {
  boardSearch?: string;
  selectedIds?: readonly string[];
}

export function sanitizeWorkItemBoardSearch(
  rawSearch: string | null | undefined,
): string {
  if (!rawSearch) return "";
  const cleaned = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch;
  if (!cleaned) return "";
  const params = new URLSearchParams(cleaned);
  const filters = createWorkItemDashboardFilters(params);
  const sort = createWorkItemDashboardSort(params.get("sort"));
  return workItemDashboardSortSearch(
    workItemDashboardFiltersSearch(filters),
    sort,
  );
}

export function workItemPairPath(
  tenantId: string,
  leftId: string,
  rightId: string,
  boardSearch?: string,
) {
  const params = new URLSearchParams({ left: leftId, right: rightId });
  const safeBoardSearch = sanitizeWorkItemBoardSearch(boardSearch);
  if (safeBoardSearch) {
    params.set("from", safeBoardSearch.replace(/^\?/u, ""));
  }
  return `/t/${encodeURIComponent(tenantId)}/dashboard/side-by-side?${params}`;
}

/**
 * How two Work Items differ on state, priority, and whether a room is doing
 * the work. Same facts produce one sentence instead of a list of matches.
 */
export function workItemPairContrast(
  left: WorkItemPairFacts,
  right: WorkItemPairFacts,
  t: Translate = translate,
): string {
  const lines: string[] = [];
  if (left.state !== right.state) {
    lines.push(
      t(m.pairStateDiff, {
        leftState: labelState(left.state, t),
        leftTitle: left.title,
        rightState: labelState(right.state, t),
        rightTitle: right.title,
      }),
    );
  }
  if (left.priority !== right.priority) {
    lines.push(
      t(m.pairPriorityDiff, {
        leftPriority: labelPriority(left.priority, t),
        leftTitle: left.title,
        rightPriority: labelPriority(right.priority, t),
        rightTitle: right.title,
      }),
    );
  }
  if (left.room !== right.room) {
    lines.push(
      t(m.pairRoomDiff, {
        withRoomTitle: left.room ? left.title : right.title,
        withoutRoomTitle: left.room ? right.title : left.title,
      }),
    );
  }
  if (lines.length === 0) {
    return t(m.pairSameFacts);
  }
  return lines.join(" ");
}

function labelState(state: string, t: Translate) {
  const message = stateMessage[state];
  return message ? t(message) : state;
}

function labelPriority(priority: string, t: Translate) {
  const message = priorityMessage[priority];
  return message ? t(message) : priority;
}
