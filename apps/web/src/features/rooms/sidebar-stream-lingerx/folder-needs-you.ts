import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import { messageLink } from "../message-link";
import { roomChatPath } from "../room-routes";
import type { SidebarSection } from "../sidebar-organization/sidebar-organization";
import type { TenantRunningTask } from "../use-room-activity";

export interface FolderPendingTarget {
  readonly createdAtMs: number;
  readonly decisionId?: string;
  readonly helperName: string;
  readonly href: string;
  readonly key: string;
  readonly messageId?: string;
  readonly roomId: string;
  readonly roomOrder: number;
}

export interface CustomFolderNeedsYouSummary {
  readonly folderId: string;
  readonly folderName: string;
  readonly helperNames: readonly string[];
  readonly pendingCount: number;
  readonly targets: readonly FolderPendingTarget[];
}

/**
 * Tenant-scoped round-robin cursors stored strictly in nested `Map`s so
 * prototype-property names (`__proto__`, `constructor`, `prototype`) can never
 * crash or pollute state.
 */
const tenantFolderCursors = new Map<string, Map<string, string>>();

function cursorScopeKey(
  accountId: string | undefined,
  tenantId: string,
): string {
  return `${accountId?.trim() || "local"}\u0000${tenantId.trim()}`;
}

export function clearFolderNeedsYouCursors(options?: {
  readonly accountId?: string;
  readonly tenantId?: string;
}): void {
  if (!options?.tenantId) {
    tenantFolderCursors.clear();
    return;
  }
  tenantFolderCursors.delete(
    cursorScopeKey(options.accountId, options.tenantId),
  );
}

/**
 * Picks the next pending target inside a custom folder in deterministic
 * round-robin order using a tenant-scoped cursor. Safe against prototype keys
 * and dynamic target removal.
 */
export function pickNextFolderPendingTarget({
  accountId,
  folderId,
  targets,
  tenantId,
}: {
  readonly accountId?: string;
  readonly folderId: string;
  readonly targets: readonly FolderPendingTarget[];
  readonly tenantId: string;
}): FolderPendingTarget | null {
  if (targets.length === 0) return null;
  const scope = cursorScopeKey(accountId, tenantId);
  let folderMap = tenantFolderCursors.get(scope);
  if (!folderMap) {
    folderMap = new Map<string, string>();
    tenantFolderCursors.set(scope, folderMap);
  }
  const previousKey = folderMap.get(folderId);
  const previousIndex =
    previousKey !== undefined
      ? targets.findIndex((item) => item.key === previousKey)
      : -1;
  const nextIndex =
    previousIndex === -1 ? 0 : (previousIndex + 1) % targets.length;
  const chosen = targets[nextIndex]!;
  folderMap.set(folderId, chosen.key);
  return chosen;
}

function buildPendingTargetHref({
  messageId,
  room,
  roomId,
  tenantId,
}: {
  readonly messageId?: string;
  readonly room?: TeamHubRoomListItem;
  readonly roomId: string;
  readonly tenantId: string;
}): string {
  if (
    room?.kind === "thread" &&
    room.parent_room_id &&
    room.root_message_id &&
    messageId
  ) {
    return `${roomChatPath(tenantId, room.parent_room_id)}?thread=${encodeURIComponent(room.root_message_id)}&message=${encodeURIComponent(messageId)}`;
  }
  const basePath = roomChatPath(tenantId, roomId);
  return messageId ? messageLink(basePath, messageId) : basePath;
}

function resolvePlainHelperName({
  decision,
  room,
  task,
}: {
  readonly decision?: TeamHubNeedsYouDecisionItem;
  readonly room?: TeamHubRoomListItem;
  readonly task?: TenantRunningTask;
}): string {
  const candidates = [
    room?.kind === "direct" ? room.direct_peer?.display_name : undefined,
    decision?.card?.requester?.display_name,
    task?.assignee_name,
    room?.name,
    decision?.room_name,
  ];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  return "Helper";
}

function parseTimestampMs(iso: string | undefined): number {
  if (!iso) return Number.MAX_SAFE_INTEGER;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
}

/**
 * Aggregates all pending "Needs You" decision targets belonging to a custom
 * sidebar folder (including direct decisions, waiting-approval tasks, and
 * threads/side-chats whose owning room lives in that folder) with zero backend
 * or OpenAPI changes.
 */
export function summarizeCustomFolderNeedsYou({
  activeDecisions,
  allRoomsById,
  parentBySideChatId,
  runningTasksByRoom,
  section,
  tenantId,
}: {
  readonly activeDecisions: readonly TeamHubNeedsYouDecisionItem[];
  readonly allRoomsById: ReadonlyMap<string, TeamHubRoomListItem>;
  readonly parentBySideChatId?: ReadonlyMap<string, string>;
  readonly runningTasksByRoom: ReadonlyMap<
    string,
    readonly TenantRunningTask[]
  >;
  readonly section: SidebarSection;
  readonly tenantId: string;
}): CustomFolderNeedsYouSummary | null {
  if (section.kind !== "custom" || !section.customSectionId) {
    return null;
  }
  const folderId = section.customSectionId;
  const folderName = section.name?.trim() || folderId;
  const roomOrderById = new Map<string, number>();
  for (let index = 0; index < section.rooms.length; index += 1) {
    roomOrderById.set(section.rooms[index]!.id, index);
  }

  const resolveOwningFolderRoom = (
    roomId: string,
  ): {
    readonly ownerRoom: TeamHubRoomListItem;
    readonly order: number;
  } | null => {
    const directOrder = roomOrderById.get(roomId);
    if (directOrder !== undefined) {
      const ownerRoom = section.rooms[directOrder];
      if (ownerRoom) return { order: directOrder, ownerRoom };
    }
    const candidate = allRoomsById.get(roomId);
    const parentId =
      candidate?.parent_room_id ?? parentBySideChatId?.get(roomId);
    if (parentId) {
      const parentOrder = roomOrderById.get(parentId);
      if (parentOrder !== undefined) {
        const ownerRoom = section.rooms[parentOrder];
        if (ownerRoom) return { order: parentOrder, ownerRoom };
      }
    }
    return null;
  };

  const targets: FolderPendingTarget[] = [];
  const seenKeys = new Set<string>();
  const decisionCoveredRoomIds = new Set<string>();

  for (const decision of activeDecisions) {
    if (!decision || decision.snoozed) continue;
    const owner = resolveOwningFolderRoom(decision.room_id);
    if (!owner) continue;
    const key = `decision:${decision.decision_id}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    decisionCoveredRoomIds.add(decision.room_id);
    decisionCoveredRoomIds.add(owner.ownerRoom.id);

    const targetRoom = allRoomsById.get(decision.room_id) ?? owner.ownerRoom;
    targets.push({
      createdAtMs: parseTimestampMs(decision.created_at),
      decisionId: decision.decision_id,
      helperName: resolvePlainHelperName({ decision, room: targetRoom }),
      href: buildPendingTargetHref({
        messageId: decision.message_id,
        room: targetRoom,
        roomId: decision.room_id,
        tenantId,
      }),
      key,
      messageId: decision.message_id,
      roomId: decision.room_id,
      roomOrder: owner.order,
    });
  }

  // Fallback/supplement: include rooms with waiting_for_approval tasks when
  // the Needs You inbox has not yet materialized a decision entry for them.
  for (let roomIndex = 0; roomIndex < section.rooms.length; roomIndex += 1) {
    const room = section.rooms[roomIndex]!;
    if (decisionCoveredRoomIds.has(room.id)) continue;
    const tasks = runningTasksByRoom.get(room.id) ?? [];
    for (const task of tasks) {
      if (task.status !== "waiting_for_approval") continue;
      const key = `task:${task.task_id}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      targets.push({
        createdAtMs: parseTimestampMs(task.started_at),
        helperName: resolvePlainHelperName({ room, task }),
        href: buildPendingTargetHref({
          room,
          roomId: room.id,
          tenantId,
        }),
        key,
        roomId: room.id,
        roomOrder: roomIndex,
      });
    }
  }

  targets.sort((left, right) => {
    if (left.roomOrder !== right.roomOrder) {
      return left.roomOrder - right.roomOrder;
    }
    if (left.createdAtMs !== right.createdAtMs) {
      return left.createdAtMs - right.createdAtMs;
    }
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });

  const helperNames: string[] = [];
  const seenNames = new Set<string>();
  for (const target of targets) {
    if (!seenNames.has(target.helperName)) {
      seenNames.add(target.helperName);
      helperNames.push(target.helperName);
    }
  }

  return {
    folderId,
    folderName,
    helperNames,
    pendingCount: targets.length,
    targets,
  };
}
