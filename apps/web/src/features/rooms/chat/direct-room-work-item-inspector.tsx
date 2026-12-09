import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense } from "react";
import { createPortal } from "react-dom";

import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { tenantRoomsQueryOptions } from "../room-queries";
import {
  roomWorkItemStatusKind,
  roomWorkItemStatusLabel,
  type RoomWorkItemStatusKind,
} from "./use-room-work-items";

// Keep heavy inspection surfaces lazy-loaded so Direct Room chat and Agent Info
// never pull modal dialogs or Work Item board modules into the initial entry graph.
const TaskConversationDialog = lazy(() =>
  import("../task-sidebar/adapters/task-conversation-dialog").then(
    (module) => ({
      default: module.TaskConversationDialog,
    }),
  ),
);

const WorkItemDetailDrawer = lazy(() =>
  import("@/features/work-items/work-item-detail-drawer").then((module) => ({
    default: module.WorkItemDetailDrawer,
  })),
);

/** Tailwind dot classes for each Work Item live or lifecycle status. */
export function workItemStatusDotClassName(
  status: RoomWorkItemStatusKind,
): string {
  switch (status) {
    case "running":
      return "bg-app-link animate-pulse motion-reduce:animate-none";
    case "waiting_for_approval":
      return "bg-app-warning animate-pulse motion-reduce:animate-none";
    case "in_progress":
      return "bg-app-link";
    case "waiting":
      return "bg-app-warning";
    case "completed":
      return "bg-app-success";
    case "failed":
      return "bg-app-danger";
    case "canceled":
    case "open":
      return "bg-muted-foreground/60";
  }
}

/** Tailwind badge classes for each Work Item live or lifecycle status. */
export function workItemStatusBadgeClassName(
  status: RoomWorkItemStatusKind,
): string {
  switch (status) {
    case "running":
    case "in_progress":
      return "bg-app-link/10 text-app-link";
    case "waiting_for_approval":
    case "waiting":
      return "bg-(--app-status-warning-surface) text-(--app-status-warning-text)";
    case "completed":
      return "bg-(--app-status-success-surface) text-(--app-status-success-text)";
    case "failed":
      return "bg-(--app-status-danger-surface) text-(--app-status-danger-text)";
    case "canceled":
    case "open":
      return "bg-muted text-muted-foreground";
  }
}

/**
 * Opens the appropriate lazy-loaded inspection surface for a Direct Room Work
 * Item: TaskConversationDialog for managed Tasks (showing live progress, tool
 * runs, approval cards, and cancellation against the origin Room) and
 * WorkItemDetailDrawer for Issues or unmanaged Work Items.
 */
export function DirectRoomWorkItemInspector({
  currentActorId,
  item,
  onClose,
  roomId,
  tenantId,
}: {
  currentActorId?: string;
  item: TeamHubWorkItem | null;
  onClose: () => void;
  roomId: string;
  tenantId: string;
}) {
  if (!item) return null;

  if (item.kind === "task" && item.task_execution) {
    return (
      <Suspense fallback={null}>
        <TaskConversationDialog
          onClose={onClose}
          originRoomId={item.origin_room_id ?? roomId}
          taskId={item.id}
          tenantId={tenantId}
          title={item.title}
        />
      </Suspense>
    );
  }

  return (
    <DirectRoomWorkItemDrawerBridge
      currentActorId={currentActorId}
      item={item}
      onClose={onClose}
      tenantId={tenantId}
    />
  );
}

function DirectRoomWorkItemDrawerBridge({
  currentActorId,
  item,
  onClose,
  tenantId,
}: {
  currentActorId?: string;
  item: TeamHubWorkItem;
  onClose: () => void;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const roomsQuery = useQuery(tenantRoomsQueryOptions(client, tenantId));
  const status = roomWorkItemStatusKind(item);
  const statusBadge = (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium",
        workItemStatusBadgeClassName(status),
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 rounded-full",
          workItemStatusDotClassName(status),
        )}
      />
      {roomWorkItemStatusLabel(item, t)}
    </span>
  );

  const drawer = (
    <div
      className="work-item-inspector-backdrop fixed inset-0 z-40 flex justify-end"
      data-testid="direct-room-work-item-drawer-overlay"
    >
      <button
        aria-label={t(commonMessages.close)}
        className="absolute inset-0 bg-black/20"
        data-voice-close
        onClick={onClose}
        tabIndex={-1}
        type="button"
      />
      <div className="work-item-inspector-panel relative z-10 flex h-full w-full max-w-[400px] shadow-2xl">
        <Suspense fallback={null}>
          <WorkItemDetailDrawer
            currentActorId={currentActorId}
            item={item}
            onClose={onClose}
            originRoomLabel={item.origin_room_name ?? ""}
            rooms={roomsQuery.data?.items ?? []}
            statusBadge={statusBadge}
            tenantId={tenantId}
          />
        </Suspense>
      </div>
    </div>
  );

  return typeof document === "undefined"
    ? drawer
    : createPortal(drawer, document.body);
}
