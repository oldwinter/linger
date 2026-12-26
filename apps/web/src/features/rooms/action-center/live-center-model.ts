import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubActorRef,
  TeamHubNeedsYouDecisionItem,
  TeamHubNeedsYouHerdrTerminalItem,
  TeamHubNeedsYouInbox,
  TeamHubNeedsYouTrackingItem,
  TeamHubRoomListItem,
  TeamHubTenantAgent,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { normalizeWorkItem } from "@/features/work-items/work-item-queries";

import { sortSubsessionTasksApprovalFirst } from "../subsession-notification-policy";
import {
  AGENT_SIDEBAR_GROUP_ORDER,
  classifyAgentSidebarGroup,
  resolveSnoozeDeadline,
  type AgentSidebarEntry,
  type AgentSidebarGroupId,
  type AgentSidebarStatusFilter,
} from "../task-sidebar/agent-task-sidebar/agent-task-sidebar-model";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";
import {
  computeActionCenterSummary,
  isRoomArchivedOrInactiveDirectPeer,
  type ActionCenterSummary,
  type ActionCenterTab,
  type ActiveRoomEntry,
  type AttentionRoomEntry,
} from "./action-center-summary";
import { collectTeamHubCursorPages } from "./live-center-ui";
import { normalizeNeedsYouInbox } from "./normalize-needs-you-inbox";

export type LiveCenterView =
  | "all"
  | "needs-you"
  | "unreads"
  | "live"
  | "schedule";

export type LiveCenterEntryKindFilter =
  | "all"
  | "work_items"
  | "decisions"
  | "runs"
  | "terminals";

export interface LiveCenterFilterState {
  agentActorId: string | null;
  kind: LiveCenterEntryKindFilter;
  query: string;
  showSnoozed: boolean;
  snoozedOnly: boolean;
  status: AgentSidebarStatusFilter;
}

export const DEFAULT_LIVE_CENTER_FILTER: LiveCenterFilterState = {
  agentActorId: null,
  kind: "all",
  query: "",
  showSnoozed: true,
  snoozedOnly: false,
  status: "all",
};

export interface LiveCenterWorkItemEntry extends AgentSidebarEntry {
  agentActor?: TeamHubActorRef;
  roomId?: string;
  roomName?: string;
  runningTask?: TenantRunningTask;
}

export interface LiveCenterAgentOption {
  actorId: string;
  count: number;
  displayName: string;
  roomId?: string;
}

export interface LiveCenterModel {
  activeRoomRuns: readonly ActiveRoomEntry[];
  agentOptions: readonly LiveCenterAgentOption[];
  allWorkItems: readonly LiveCenterWorkItemEntry[];
  attentionEntries: readonly AttentionRoomEntry[];
  blockedTerminals: readonly TeamHubNeedsYouHerdrTerminalItem[];
  counts: {
    closed: number;
    executing: number;
    inProgress: number;
    live: number;
    needsYou: number;
    planned: number;
    snoozed: number;
    totalOpen: number;
    waiting: number;
  };
  dueTrackingItems: readonly TeamHubNeedsYouTrackingItem[];
  groups: Record<AgentSidebarGroupId, readonly LiveCenterWorkItemEntry[]>;
  maxNumberChars: number;
  runningTasks: readonly TenantRunningTask[];
  snoozedDecisions: readonly TeamHubNeedsYouDecisionItem[];
  snoozedTerminals: readonly TeamHubNeedsYouHerdrTerminalItem[];
  snoozedTrackingItems: readonly TeamHubNeedsYouTrackingItem[];
  summary: ActionCenterSummary;
  unattachedDecisions: readonly TeamHubNeedsYouDecisionItem[];
}

export function liveCenterWorkItemsQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "work-items", "live-center"] as const;
}

export function liveCenterWorkItemsQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
) {
  return queryOptions({
    queryFn: async () => {
      const page = await collectTeamHubCursorPages(
        (pagination) =>
          teamHubData(
            client.api.GET("/v0/tenants/{tenantId}/work-items", {
              params: {
                path: { tenantId },
                query: { ...pagination, scope: "tenant" },
              },
            }),
          ),
        { pageSize: 100 },
      );
      const rawItems = Array.isArray(page.items) ? page.items : [];
      return rawItems
        .filter(
          (item): item is TeamHubWorkItem =>
            Boolean(item) && item.tenant_id === tenantId,
        )
        .map(normalizeWorkItem);
    },
    queryKey: liveCenterWorkItemsQueryKey(tenantId),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    staleTime: 10_000,
  });
}

export function isLiveCenterFilterActive(
  filter: LiveCenterFilterState,
): boolean {
  return (
    filter.agentActorId !== null ||
    filter.kind !== "all" ||
    filter.status !== "all" ||
    !filter.showSnoozed ||
    filter.snoozedOnly ||
    filter.query.trim().length > 0
  );
}

/**
 * Translates legacy Action Center tab deep-links (`needs-you`, `waiting`,
 * `running`, `snoozed`) into the unified Live Center view and filter state.
 */
export function resolveLiveCenterTargetForTab(tab?: ActionCenterTab): {
  filter: LiveCenterFilterState;
  view: LiveCenterView;
} {
  switch (tab) {
    case "needs-you":
      return {
        filter: { ...DEFAULT_LIVE_CENTER_FILTER, showSnoozed: false },
        view: "needs-you",
      };
    case "running":
      return {
        filter: { ...DEFAULT_LIVE_CENTER_FILTER },
        view: "live",
      };
    case "waiting":
      return {
        filter: {
          ...DEFAULT_LIVE_CENTER_FILTER,
          showSnoozed: false,
          status: "waiting",
        },
        view: "all",
      };
    case "snoozed":
      return {
        filter: {
          ...DEFAULT_LIVE_CENTER_FILTER,
          showSnoozed: true,
          snoozedOnly: true,
        },
        view: "all",
      };
    default:
      return {
        filter: { ...DEFAULT_LIVE_CENTER_FILTER },
        view: "all",
      };
  }
}

function primaryAgentForWorkItem(
  item: TeamHubWorkItem,
  roomsById: ReadonlyMap<string, TeamHubRoomListItem>,
): TeamHubActorRef | undefined {
  const assignees = Array.isArray(item.assignees) ? item.assignees : [];
  const assignedAgent = assignees.find(
    (assignment) => assignment?.actor?.kind === "agent",
  )?.actor;
  if (assignedAgent) return assignedAgent;
  const originRoom = item.origin_room_id
    ? roomsById.get(item.origin_room_id)
    : undefined;
  if (originRoom?.direct_peer?.kind === "agent") {
    return originRoom.direct_peer;
  }
  const workRoom = item.work_room_id
    ? roomsById.get(item.work_room_id)
    : undefined;
  if (workRoom?.direct_peer?.kind === "agent") {
    return workRoom.direct_peer;
  }
  return undefined;
}

function agentIdForRoom(
  room: TeamHubRoomListItem | undefined,
): string | undefined {
  return room?.direct_peer?.kind === "agent" ? room.direct_peer.id : undefined;
}

function roomNameLabel(room: TeamHubRoomListItem | undefined): string {
  if (!room) return "";
  if (
    room.kind === "direct" &&
    typeof room.direct_peer?.display_name === "string" &&
    room.direct_peer.display_name
  ) {
    return room.direct_peer.display_name;
  }
  return typeof room.name === "string" ? room.name : "";
}

function matchesQuery(
  parts: readonly (string | null | undefined)[],
  q: string,
) {
  if (!q) return true;
  for (const part of parts) {
    if (typeof part === "string" && part.toLowerCase().includes(q)) return true;
  }
  return false;
}

function entryTimestamp(entry: LiveCenterWorkItemEntry): number {
  const raw = entry.item.updated_at || entry.item.created_at;
  const parsed = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Excludes running background tasks whose linked Work Item is already
 * represented in the `in_progress` Work Item group, while preserving standalone
 * tasks and tasks attached to non-`in_progress` Work Items (`waiting`,
 * `planned`, `needs_you`, `closed`) so counts and inline cards stay 1:1.
 */
export function deduplicateInProgressRunningTasks(
  runningTasks: readonly TenantRunningTask[],
  inProgressWorkItemIds: ReadonlySet<string>,
): TenantRunningTask[] {
  return runningTasks.filter(
    (task) =>
      !task.work_item_id || !inProgressWorkItemIds.has(task.work_item_id),
  );
}

/**
 * Pure cross-agent projection combining tenant Work Items, Needs You Inbox,
 * active Room/Thread runs, and Tenant Agents into Orca-aligned Activity groups
 * with deduplicated counts and multi-dimensional filtering.
 */
export function buildLiveCenterModel({
  agents = [],
  failedRoomIds,
  failedRoomsByRoomId,
  filter,
  inbox,
  nowMs,
  rooms,
  runningRoomIds,
  runningTasks,
  workItems,
}: {
  agents?: readonly TeamHubTenantAgent[];
  failedRoomIds: readonly string[];
  failedRoomsByRoomId?: ReadonlyMap<string, TenantFailedRoomRun>;
  filter: LiveCenterFilterState;
  inbox: TeamHubNeedsYouInbox;
  nowMs: number;
  rooms: readonly TeamHubRoomListItem[];
  runningRoomIds: readonly string[];
  runningTasks: readonly TenantRunningTask[];
  workItems: readonly TeamHubWorkItem[];
}): LiveCenterModel {
  const safeAgents = Array.isArray(agents)
    ? agents.filter((agent): agent is TeamHubTenantAgent =>
        Boolean(agent?.actor?.id),
      )
    : [];
  const safeRooms = Array.isArray(rooms)
    ? rooms.filter((room): room is TeamHubRoomListItem => Boolean(room?.id))
    : [];
  const safeFailedRoomIds = Array.isArray(failedRoomIds) ? failedRoomIds : [];
  const safeRunningRoomIds = Array.isArray(runningRoomIds)
    ? runningRoomIds
    : [];
  const safeRunningTasks = Array.isArray(runningTasks)
    ? runningTasks.filter((task): task is TenantRunningTask =>
        Boolean(task?.task_id),
      )
    : [];
  const safeWorkItems = Array.isArray(workItems)
    ? workItems.filter((item): item is TeamHubWorkItem => Boolean(item?.id))
    : [];

  const normalizedInbox = normalizeNeedsYouInbox(inbox);
  const summary = computeActionCenterSummary({
    failedRoomIds: safeFailedRoomIds,
    failedRoomsByRoomId,
    inbox: normalizedInbox,
    rooms: safeRooms,
    runningRoomIds: safeRunningRoomIds,
    runningTasks: safeRunningTasks,
  });

  const roomsById = new Map(safeRooms.map((room) => [room.id, room] as const));
  const runningTaskByWorkItemId = new Map<string, TenantRunningTask>();
  for (const task of safeRunningTasks) {
    if (task.work_item_id) {
      runningTaskByWorkItemId.set(task.work_item_id, task);
    }
  }

  // Merge tenant work items with any waiting_work_items returned by inbox so
  // even standalone/partial environments without `/work-items` still surface items.
  const mergedItemsById = new Map<string, TeamHubWorkItem>();
  for (const rawItem of safeWorkItems) {
    const item = normalizeWorkItem(rawItem);
    if (!item.archived_at) {
      mergedItemsById.set(item.id, item);
    }
  }
  const inboxSnoozeByWorkItemId = new Map<string, string>();
  const inboxPendingDecisionIdsByWorkItemId = new Map<string, string[]>();
  for (const waitingEntry of normalizedInbox.waiting_work_items) {
    const wi = waitingEntry?.work_item;
    if (!wi?.id) continue;
    if (!wi.archived_at && !mergedItemsById.has(wi.id)) {
      mergedItemsById.set(wi.id, normalizeWorkItem(wi));
    }
    if (wi.snoozed_until) {
      inboxSnoozeByWorkItemId.set(wi.id, wi.snoozed_until);
    }
    const pendingDecisionIds = Array.isArray(waitingEntry.pending_decision_ids)
      ? waitingEntry.pending_decision_ids.filter(
          (id): id is string => typeof id === "string" && id.length > 0,
        )
      : [];
    if (pendingDecisionIds.length > 0) {
      inboxPendingDecisionIdsByWorkItemId.set(wi.id, pendingDecisionIds);
    }
  }

  const pendingDecisions = normalizedInbox.decisions.filter(
    (decision) => decision?.card?.status === "pending",
  );
  const decisionsById = new Map(
    pendingDecisions.map((decision) => [decision.decision_id, decision]),
  );

  const explicitlyLinkedDecisionIds = new Set<string>();
  for (const decisionIds of inboxPendingDecisionIdsByWorkItemId.values()) {
    for (const decisionId of decisionIds) {
      explicitlyLinkedDecisionIds.add(decisionId);
    }
  }
  for (const decision of pendingDecisions) {
    if (
      decision.alter_ego_task_id &&
      mergedItemsById.has(decision.alter_ego_task_id)
    ) {
      explicitlyLinkedDecisionIds.add(decision.decision_id);
    }
  }

  const openItemsPerWorkRoom = new Map<string, number>();
  for (const item of mergedItemsById.values()) {
    if (item.state === "resolved" || !item.work_room_id) continue;
    openItemsPerWorkRoom.set(
      item.work_room_id,
      (openItemsPerWorkRoom.get(item.work_room_id) ?? 0) + 1,
    );
  }

  const attachedDecisionIds = new Set<string>();
  const rawWorkEntries: LiveCenterWorkItemEntry[] = [];
  for (const item of mergedItemsById.values()) {
    const decisionMap = new Map<string, TeamHubNeedsYouDecisionItem>();
    if (item.state !== "resolved") {
      for (const decisionId of inboxPendingDecisionIdsByWorkItemId.get(
        item.id,
      ) ?? []) {
        const found = decisionsById.get(decisionId);
        if (found) decisionMap.set(found.decision_id, found);
      }
      const dedicatedWorkRoom =
        Boolean(item.work_room_id) &&
        item.work_room_id !== item.origin_room_id &&
        (openItemsPerWorkRoom.get(item.work_room_id!) ?? 0) === 1;
      for (const decision of pendingDecisions) {
        if (decision.alter_ego_task_id === item.id) {
          decisionMap.set(decision.decision_id, decision);
        } else if (
          dedicatedWorkRoom &&
          decision.room_id === item.work_room_id &&
          !explicitlyLinkedDecisionIds.has(decision.decision_id)
        ) {
          decisionMap.set(decision.decision_id, decision);
        }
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
    const agentActor = primaryAgentForWorkItem(item, roomsById);
    const roomId = item.work_room_id ?? item.origin_room_id ?? undefined;
    const room = roomId ? roomsById.get(roomId) : undefined;
    const roomName = item.origin_room_name || roomNameLabel(room) || undefined;
    const runningTask = runningTaskByWorkItemId.get(item.id);
    rawWorkEntries.push({
      agentActor,
      decisions,
      group,
      id: item.id,
      item,
      roomId,
      roomName,
      runningTask,
      snoozed: snoozedUntil !== null,
      snoozedUntil,
    });
  }

  const rawUnattachedDecisions = pendingDecisions.filter(
    (decision) => !attachedDecisionIds.has(decision.decision_id),
  );

  // Build agent directory options with active counts for cross-agent filtering.
  const agentDirectory = new Map<string, LiveCenterAgentOption>();
  const directRoomByAgentId = new Map<string, string>();
  const inactiveDirectAgentIds = new Set<string>();
  for (const room of safeRooms) {
    if (
      room.kind === "direct" &&
      room.direct_peer?.kind === "agent" &&
      room.direct_peer.id
    ) {
      if (isRoomArchivedOrInactiveDirectPeer(room)) {
        inactiveDirectAgentIds.add(room.direct_peer.id);
        continue;
      }
      directRoomByAgentId.set(room.direct_peer.id, room.id);
      if (!agentDirectory.has(room.direct_peer.id)) {
        agentDirectory.set(room.direct_peer.id, {
          actorId: room.direct_peer.id,
          count: 0,
          displayName:
            typeof room.direct_peer.display_name === "string"
              ? room.direct_peer.display_name
              : "",
          roomId: room.id,
        });
      }
    }
  }
  for (const reg of safeAgents) {
    if (
      reg.archived_at ||
      reg.status === "archived" ||
      (inactiveDirectAgentIds.has(reg.actor.id) &&
        !directRoomByAgentId.has(reg.actor.id))
    ) {
      continue;
    }
    const existing = agentDirectory.get(reg.actor.id);
    if (!existing) {
      agentDirectory.set(reg.actor.id, {
        actorId: reg.actor.id,
        count: 0,
        displayName:
          typeof reg.actor.display_name === "string"
            ? reg.actor.display_name
            : "",
        roomId: directRoomByAgentId.get(reg.actor.id),
      });
    }
  }
  const bumpAgent = (
    actorId: string | undefined,
    displayName: string | undefined,
  ) => {
    if (!actorId) return;
    const existing = agentDirectory.get(actorId);
    if (existing) {
      existing.count += 1;
    } else if (displayName) {
      agentDirectory.set(actorId, {
        actorId,
        count: 1,
        displayName,
        roomId: directRoomByAgentId.get(actorId),
      });
    }
  };
  for (const entry of rawWorkEntries) {
    if (entry.group !== "closed") {
      bumpAgent(entry.agentActor?.id, entry.agentActor?.display_name);
    }
  }
  for (const decision of rawUnattachedDecisions) {
    const requester = decision?.card?.requester;
    if (!decision.snoozed && requester?.kind === "agent") {
      bumpAgent(requester.id, requester.display_name);
    }
  }
  for (const task of safeRunningTasks) {
    bumpAgent(task.assignee_agent_id, task.assignee_name);
  }
  const agentOptions = [...agentDirectory.values()].sort(
    (left, right) =>
      right.count - left.count ||
      (left.displayName ?? "").localeCompare(right.displayName ?? ""),
  );

  // Unfiltered counts across the workspace for tab badges & summaries.
  const rawGroupCounts: Record<AgentSidebarGroupId, number> = {
    needs_you: 0,
    in_progress: 0,
    waiting: 0,
    planned: 0,
    closed: 0,
  };
  const inProgressWorkItemIds = new Set<string>();
  let executingInProgressWorkCount = 0;
  let snoozedWorkCount = 0;
  for (const entry of rawWorkEntries) {
    rawGroupCounts[entry.group] += 1;
    if (entry.group === "in_progress") {
      inProgressWorkItemIds.add(entry.id);
      const execStatus = entry.item.task_execution?.status;
      if (
        Boolean(entry.runningTask) ||
        execStatus === "running" ||
        execStatus === "waiting_for_approval"
      ) {
        executingInProgressWorkCount += 1;
      }
    }
    if (entry.snoozed) snoozedWorkCount += 1;
  }
  const activeUnattachedDecisionCount = rawUnattachedDecisions.filter(
    (decision) => !decision.snoozed,
  ).length;
  const snoozedDecisionCount = rawUnattachedDecisions.filter(
    (decision) => decision.snoozed,
  ).length;

  const inProgressRunningTasks = deduplicateInProgressRunningTasks(
    safeRunningTasks,
    inProgressWorkItemIds,
  );

  const totalNeedsYou =
    rawGroupCounts.needs_you +
    activeUnattachedDecisionCount +
    summary.activeTerminals.length +
    summary.activeTrackingItems.length +
    summary.attentionItemCount;
  const totalInProgress =
    rawGroupCounts.in_progress +
    inProgressRunningTasks.length +
    summary.activeRunCount;
  const totalExecuting =
    executingInProgressWorkCount +
    inProgressRunningTasks.length +
    summary.activeRunCount;
  const totalLive = totalInProgress;

  // Apply multi-dimensional filters.
  const q = (typeof filter.query === "string" ? filter.query : "")
    .trim()
    .toLowerCase();
  const agentId = filter.agentActorId;
  const allowWorkItems = filter.kind === "all" || filter.kind === "work_items";
  const allowDecisions = filter.kind === "all" || filter.kind === "decisions";
  const allowRuns = filter.kind === "all" || filter.kind === "runs";
  const allowTerminals = filter.kind === "all" || filter.kind === "terminals";

  const filteredWorkEntries = allowWorkItems
    ? rawWorkEntries.filter((entry) => {
        if (filter.status !== "all" && entry.group !== filter.status) {
          return false;
        }
        if (filter.snoozedOnly && !entry.snoozed) return false;
        if (!filter.showSnoozed && entry.snoozed) return false;
        if (agentId) {
          const assignees = Array.isArray(entry.item.assignees)
            ? entry.item.assignees
            : [];
          const matchesAssignee = assignees.some(
            (assignment) => assignment?.actor?.id === agentId,
          );
          const matchesPrimary = entry.agentActor?.id === agentId;
          if (!matchesAssignee && !matchesPrimary) return false;
        }
        return matchesQuery(
          [
            `#${entry.item.number}`,
            String(entry.item.number),
            entry.item.title,
            entry.item.wait_reason,
            entry.item.goal_title,
            entry.agentActor?.display_name,
            entry.roomName,
          ],
          q,
        );
      })
    : [];

  const groups: Record<AgentSidebarGroupId, LiveCenterWorkItemEntry[]> = {
    needs_you: [],
    in_progress: [],
    waiting: [],
    planned: [],
    closed: [],
  };
  for (const entry of filteredWorkEntries) {
    groups[entry.group].push(entry);
  }
  for (const groupId of AGENT_SIDEBAR_GROUP_ORDER) {
    groups[groupId].sort((left, right) => {
      if (left.snoozed !== right.snoozed) return left.snoozed ? 1 : -1;
      if (groupId === "in_progress") {
        const leftApproval =
          left.runningTask?.status === "waiting_for_approval" ||
          left.item.task_execution?.status === "waiting_for_approval" ||
          left.decisions.length > 0;
        const rightApproval =
          right.runningTask?.status === "waiting_for_approval" ||
          right.item.task_execution?.status === "waiting_for_approval" ||
          right.decisions.length > 0;
        if (leftApproval !== rightApproval) return leftApproval ? -1 : 1;
      }
      const diff = entryTimestamp(right) - entryTimestamp(left);
      if (diff !== 0) return diff;
      return right.item.number - left.item.number;
    });
  }
  const allWorkItems = AGENT_SIDEBAR_GROUP_ORDER.flatMap(
    (groupId) => groups[groupId],
  );
  const maxNumberChars = allWorkItems.reduce(
    (max, entry) => Math.max(max, `#${entry.item.number}`.length),
    3,
  );

  const statusAllowsNeedsYou =
    filter.status === "all" || filter.status === "needs_you";
  const statusAllowsInProgress =
    filter.status === "all" || filter.status === "in_progress";

  const matchesDecision = (decision: TeamHubNeedsYouDecisionItem) => {
    const card = decision?.card;
    const requester = card?.requester;
    if (agentId) {
      const roomAgentId = agentIdForRoom(roomsById.get(decision.room_id));
      if (requester?.id !== agentId && roomAgentId !== agentId) {
        return false;
      }
    }
    return matchesQuery(
      [card?.title, decision.room_name, requester?.display_name],
      q,
    );
  };

  const unattachedDecisions =
    allowDecisions && statusAllowsNeedsYou && !filter.snoozedOnly
      ? rawUnattachedDecisions.filter(
          (decision) => !decision.snoozed && matchesDecision(decision),
        )
      : [];

  const snoozedDecisions =
    allowDecisions && statusAllowsNeedsYou && filter.showSnoozed
      ? rawUnattachedDecisions.filter(
          (decision) => decision.snoozed && matchesDecision(decision),
        )
      : [];

  const matchesTerminal = (terminal: TeamHubNeedsYouHerdrTerminalItem) => {
    if (agentId) {
      const roomAgentId = terminal.room_id
        ? agentIdForRoom(roomsById.get(terminal.room_id))
        : undefined;
      if (roomAgentId !== agentId) return false;
    }
    return matchesQuery(
      [
        terminal.title,
        terminal.name,
        terminal.app,
        terminal.address,
        terminal.computer_name,
        terminal.block_reason,
        terminal.room_name,
      ],
      q,
    );
  };

  const blockedTerminals =
    allowTerminals && statusAllowsNeedsYou && !filter.snoozedOnly
      ? summary.activeTerminals.filter(matchesTerminal)
      : [];

  const snoozedTerminals =
    allowTerminals && statusAllowsNeedsYou && filter.showSnoozed
      ? summary.snoozedTerminals.filter(matchesTerminal)
      : [];

  const dueTrackingItems =
    allowWorkItems && statusAllowsNeedsYou && !filter.snoozedOnly
      ? summary.activeTrackingItems.filter((item) =>
          matchesQuery([item.content, item.due_text, item.source_ref], q),
        )
      : [];

  const snoozedTrackingItems =
    allowWorkItems && statusAllowsNeedsYou && filter.showSnoozed
      ? summary.snoozedTrackingItems.filter((item) =>
          matchesQuery([item.content, item.due_text, item.source_ref], q),
        )
      : [];

  const attentionEntries =
    allowRuns && statusAllowsNeedsYou && !filter.snoozedOnly
      ? summary.attentionEntries.filter((entry) => {
          if (agentId) {
            const roomAgentId = agentIdForRoom(entry.room);
            if (roomAgentId !== agentId) return false;
          }
          return matchesQuery(
            [
              roomNameLabel(entry.room),
              entry.failedRun?.agent_display_name,
              entry.failedRun?.failure?.code,
              ...(Array.isArray(entry.threads) ? entry.threads : []).map(
                (child) => roomNameLabel(child.room),
              ),
            ],
            q,
          );
        })
      : [];

  const visibleInProgressWorkItemIds = new Set(
    groups.in_progress.map((entry) => entry.id),
  );
  const filteredRunningTasks =
    allowRuns && statusAllowsInProgress && !filter.snoozedOnly
      ? sortSubsessionTasksApprovalFirst(
          deduplicateInProgressRunningTasks(
            summary.runningTasks,
            visibleInProgressWorkItemIds,
          ).filter((task) => {
            const originRoom = task.origin_room_id
              ? roomsById.get(task.origin_room_id)
              : undefined;
            if (agentId) {
              const roomAgentId = agentIdForRoom(originRoom);
              if (
                task.assignee_agent_id !== agentId &&
                roomAgentId !== agentId
              ) {
                return false;
              }
            }
            return matchesQuery(
              [
                task.title,
                task.assignee_name,
                task.latest_summary,
                roomNameLabel(originRoom),
              ],
              q,
            );
          }),
        )
      : [];

  const activeRoomRuns =
    allowRuns && statusAllowsInProgress && !filter.snoozedOnly
      ? summary.activeEntries.filter((entry) => {
          if (agentId) {
            const roomAgentId = agentIdForRoom(entry.room);
            if (roomAgentId !== agentId) return false;
          }
          return matchesQuery(
            [
              roomNameLabel(entry.room),
              entry.room.latest_message?.raw_message,
              ...(Array.isArray(entry.threads) ? entry.threads : []).map(
                (thread) => roomNameLabel(thread),
              ),
            ],
            q,
          );
        })
      : [];

  return {
    activeRoomRuns,
    agentOptions,
    allWorkItems,
    attentionEntries,
    blockedTerminals,
    counts: {
      closed: rawGroupCounts.closed,
      executing: totalExecuting,
      inProgress: totalInProgress,
      live: totalLive,
      needsYou: totalNeedsYou,
      planned: rawGroupCounts.planned,
      snoozed:
        snoozedWorkCount +
        snoozedDecisionCount +
        summary.snoozedTerminals.length +
        summary.snoozedTrackingItems.length,
      totalOpen:
        totalNeedsYou +
        totalInProgress +
        rawGroupCounts.waiting +
        rawGroupCounts.planned,
      waiting: rawGroupCounts.waiting,
    },
    dueTrackingItems,
    groups,
    maxNumberChars,
    runningTasks: filteredRunningTasks,
    snoozedDecisions,
    snoozedTerminals,
    snoozedTrackingItems,
    summary,
    unattachedDecisions,
  };
}
