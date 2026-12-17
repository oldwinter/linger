import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { formatDateTime } from "@/lib/date-format";

import { runtimeStatusMessages } from "../runtime-status/runtime-status.messages";
import { directRoomWorkItemsMessages as m } from "./direct-room-work-items.messages";

const EMPTY_WORK_ITEMS: readonly TeamHubWorkItem[] = [];

export type RoomWorkItemStatusKind =
  | "running"
  | "waiting_for_approval"
  | "in_progress"
  | "waiting"
  | "completed"
  | "failed"
  | "canceled"
  | "open";

/**
 * Query key for Room-scoped Work Items (including specialist-assigned Work
 * Items in Direct Rooms). Shares the ["teamhub", tenantId, "work-items"] prefix
 * so TeamHubEventSync invalidates it alongside Tenant Work Item updates.
 */
export function roomWorkItemsQueryKey(tenantId: string, roomId: string) {
  return ["teamhub", tenantId, "work-items", "room", roomId] as const;
}

/** Reports whether a Work Item currently has a live running or awaiting-approval Task execution. */
export function isRoomWorkItemExecuting(item: TeamHubWorkItem): boolean {
  if (!item || typeof item !== "object") return false;
  const status = item.task_execution?.status;
  return status === "running" || status === "waiting_for_approval";
}

/**
 * Reports whether a non-archived Work Item is actively running, in progress, or
 * waiting. Delegated Tasks whose execution is already `idle`, `failed`, or
 * `canceled` (and not explicitly `waiting`) are treated as finished rather than
 * active so stale tasks never masquerade as live work.
 */
export function isRoomWorkItemActive(item: TeamHubWorkItem): boolean {
  if (
    !item ||
    typeof item !== "object" ||
    item.archived_at ||
    item.state === "resolved"
  ) {
    return false;
  }
  if (item.task_execution) {
    return isRoomWorkItemExecuting(item) || item.state === "waiting";
  }
  return item.state === "in_progress" || item.state === "waiting";
}

/** Reports whether a non-archived Work Item has recently completed or stopped. */
export function isRoomWorkItemRecentlyFinished(item: TeamHubWorkItem): boolean {
  if (
    !item ||
    typeof item !== "object" ||
    item.archived_at ||
    isRoomWorkItemActive(item)
  ) {
    return false;
  }
  const execStatus = item.task_execution?.status;
  return (
    item.state === "resolved" ||
    execStatus === "idle" ||
    execStatus === "failed" ||
    execStatus === "canceled"
  );
}

/** Maps a Work Item's execution and lifecycle state into one concise UI status kind. */
export function roomWorkItemStatusKind(
  item: TeamHubWorkItem,
): RoomWorkItemStatusKind {
  if (!item || typeof item !== "object") return "open";
  const execStatus = item.task_execution?.status;
  if (execStatus === "running") return "running";
  if (execStatus === "waiting_for_approval") return "waiting_for_approval";
  if (item.state === "resolved") {
    return item.resolution === "failed" ? "failed" : "completed";
  }
  if (execStatus === "failed") return "failed";
  if (execStatus === "canceled") return "canceled";
  if (item.state === "waiting") return "waiting";
  if (item.state === "in_progress") return "in_progress";
  if (execStatus === "idle") return "completed";
  return "open";
}

const statusLabelMessages: Record<RoomWorkItemStatusKind, Message<string>> = {
  running: m.statusRunning,
  waiting_for_approval: m.statusWaitingApproval,
  in_progress: m.statusInProgress,
  waiting: m.statusWaiting,
  completed: m.statusCompleted,
  failed: m.statusFailed,
  canceled: m.statusCanceled,
  open: m.statusOpen,
};

/** Returns the localized label for a Work Item's live or lifecycle status. */
export function roomWorkItemStatusLabel(
  item: TeamHubWorkItem,
  t: Translate,
): string {
  return t(statusLabelMessages[roomWorkItemStatusKind(item)]);
}

/** Splits Room Work Items into active, recently finished, and remaining items. */
export function partitionDirectRoomWorkItems(
  items: readonly TeamHubWorkItem[],
) {
  const active: TeamHubWorkItem[] = [];
  const recentlyCompleted: TeamHubWorkItem[] = [];
  const other: TeamHubWorkItem[] = [];
  const safeItems: TeamHubWorkItem[] = [];

  if (!Array.isArray(items)) {
    return { active, all: safeItems, other, recentlyCompleted };
  }

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    safeItems.push(item);
    if (item.archived_at) continue;
    if (isRoomWorkItemActive(item)) {
      active.push(item);
    } else if (isRoomWorkItemRecentlyFinished(item)) {
      recentlyCompleted.push(item);
    } else {
      other.push(item);
    }
  }

  return { active, all: safeItems, other, recentlyCompleted };
}

/** Formats a Work Item's recent activity timestamp as compact relative or calendar text. */
export function formatWorkItemRecentActivity(
  timestamp: string,
  now: number,
  t: Translate,
  locale: string,
): string {
  const parsed = Date.parse(timestamp);
  if (Number.isNaN(parsed)) return timestamp;
  const elapsedMinutes = Math.max(0, Math.floor((now - parsed) / 60_000));
  if (elapsedMinutes < 1) return t(commonMessages.justNow);
  if (elapsedMinutes < 60) {
    return t(runtimeStatusMessages.runningMinutes, { minutes: elapsedMinutes });
  }
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) {
    return t(runtimeStatusMessages.runningHours, { hours: elapsedHours });
  }
  return formatDateTime(
    timestamp,
    { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" },
    locale,
  );
}

/**
 * Loads Room-linked and Direct Room specialist-assigned Work Items.
 * Keeps lightweight fallback polling active only while an execution is running
 * or waiting for approval, mirroring useRoomBackgroundTasks.
 */
export function useRoomWorkItems({
  client,
  enabled = true,
  includeAssigned = true,
  roomId,
  tenantId,
}: {
  client: Pick<TeamHubClient, "api">;
  enabled?: boolean;
  includeAssigned?: boolean;
  roomId: string;
  tenantId: string;
}) {
  const query = useQuery({
    queryKey: roomWorkItemsQueryKey(tenantId, roomId),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/rooms/{roomId}/work-items", {
          params: {
            path: { roomId },
            query: { include_assigned: includeAssigned, limit: 50 },
          },
        }),
      ),
    enabled: enabled && Boolean(roomId),
    staleTime: 5_000,
    refetchInterval: (current) =>
      Array.isArray(current.state.data?.items) &&
      current.state.data.items.some(isRoomWorkItemExecuting)
        ? 10_000
        : false,
  });

  const items = Array.isArray(query.data?.items)
    ? query.data.items
    : EMPTY_WORK_ITEMS;
  const partitioned = useMemo(
    () => partitionDirectRoomWorkItems(items),
    [items],
  );

  return {
    ...partitioned,
    isError: query.isError,
    isPending: query.isPending,
    refetch: query.refetch,
  };
}
