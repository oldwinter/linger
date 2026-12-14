import type { TeamHubSideChatSummary } from "@/features/teamhub/teamhub-types";

import type { RoomFilterMode } from "../room-unread-filter";

export interface ActiveSideChatIndex {
  readonly byParentRoomId: ReadonlyMap<
    string,
    readonly TeamHubSideChatSummary[]
  >;
  readonly parentBySideChatId: ReadonlyMap<string, string>;
}

export interface ParentSideChatRollup {
  readonly activeCount: number;
  readonly hasActiveChild: boolean;
  readonly hasFailedChild: boolean;
  readonly hasRunningChild: boolean;
  readonly latestActivityIso: string | undefined;
  readonly latestActivityMs: number;
  readonly unreadCount: number;
}

export function sideChatActivityIso(
  item: Pick<
    TeamHubSideChatSummary,
    "created_at" | "latest_message" | "updated_at"
  >,
): string {
  return item.latest_message?.created_at ?? item.updated_at ?? item.created_at;
}

export function sideChatActivityMs(
  item: Pick<
    TeamHubSideChatSummary,
    "created_at" | "latest_message" | "updated_at"
  >,
): number {
  const parsed = Date.parse(sideChatActivityIso(item));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function isSideChatRunning(
  item: Pick<TeamHubSideChatSummary, "id" | "run_state">,
  runningRoomIds: ReadonlySet<string>,
): boolean {
  return item.run_state === "running" || runningRoomIds.has(item.id);
}

/**
 * Indexes non-archived Side Chats by their parent Direct Room, sorted newest
 * activity first for deterministic tree rendering.
 */
export function indexActiveSideChats(
  items: readonly TeamHubSideChatSummary[] | null | undefined,
): ActiveSideChatIndex {
  const grouped = new Map<string, TeamHubSideChatSummary[]>();
  const parentBySideChatId = new Map<string, string>();
  if (!Array.isArray(items)) {
    return {
      byParentRoomId: grouped,
      parentBySideChatId,
    };
  }

  for (const item of items) {
    if (
      !item ||
      !item.id ||
      !item.side_chat_of_room_id ||
      item.archived_at ||
      item.side_chat_kind === "btw"
    ) {
      continue;
    }
    parentBySideChatId.set(item.id, item.side_chat_of_room_id);
    const list = grouped.get(item.side_chat_of_room_id);
    if (list) {
      list.push(item);
    } else {
      grouped.set(item.side_chat_of_room_id, [item]);
    }
  }

  for (const list of grouped.values()) {
    list.sort(
      (left, right) =>
        sideChatActivityMs(right) - sideChatActivityMs(left) ||
        right.id.localeCompare(left.id),
    );
  }

  return {
    byParentRoomId: grouped,
    parentBySideChatId,
  };
}

/**
 * Aggregates status across a Direct Room's active Side Chats so collapsed rows
 * and sidebar filters stay honest about hidden child activity.
 */
export function summarizeParentSideChats({
  activeRoomId,
  failedRoomIds,
  runningRoomIds,
  sideChats,
}: {
  activeRoomId?: string;
  failedRoomIds: ReadonlySet<string>;
  runningRoomIds: ReadonlySet<string>;
  sideChats: readonly TeamHubSideChatSummary[];
}): ParentSideChatRollup {
  let unreadCount = 0;
  let hasRunningChild = false;
  let hasFailedChild = false;
  let hasActiveChild = false;
  let latestActivityMs = 0;
  let latestActivityIso: string | undefined;

  const safeSideChats = Array.isArray(sideChats)
    ? sideChats.filter((item): item is TeamHubSideChatSummary => Boolean(item))
    : [];

  for (const item of safeSideChats) {
    unreadCount += item.unread_message_count ?? 0;
    if (isSideChatRunning(item, runningRoomIds)) hasRunningChild = true;
    if (failedRoomIds.has(item.id)) hasFailedChild = true;
    if (activeRoomId && item.id === activeRoomId) hasActiveChild = true;
    const itemIso = sideChatActivityIso(item);
    const itemMs = Date.parse(itemIso);
    if (Number.isFinite(itemMs) && itemMs > latestActivityMs) {
      latestActivityMs = itemMs;
      latestActivityIso = itemIso;
    }
  }

  return {
    activeCount: safeSideChats.length,
    hasActiveChild,
    hasFailedChild,
    hasRunningChild,
    latestActivityIso,
    latestActivityMs,
    unreadCount,
  };
}

/**
 * Chooses the timestamp displayed on a parent Direct Room row: when collapsed,
 * surfaces the freshest activity across the Home Chat and its active Side
 * Chats; when expanded, keeps the parent row scoped to the Home Chat itself.
 */
export function resolveParentActivityIso({
  collapsed,
  homeLatestMessageIso,
  rollup,
}: {
  collapsed: boolean;
  homeLatestMessageIso: string | undefined;
  rollup: ParentSideChatRollup | undefined;
}): string | undefined {
  if (!collapsed || !rollup || rollup.activeCount === 0) {
    return homeLatestMessageIso;
  }
  const homeMs = homeLatestMessageIso ? Date.parse(homeLatestMessageIso) : 0;
  const validHomeMs = Number.isFinite(homeMs) ? homeMs : 0;
  if (rollup.latestActivityIso && rollup.latestActivityMs > validHomeMs) {
    return rollup.latestActivityIso;
  }
  return homeLatestMessageIso;
}

/**
 * Filters a parent's Side Chats when a sidebar attention filter is active.
 * Returns only matching children when any match; otherwise preserves the full
 * list so expanding a parent that matched on its Home Chat still shows them.
 */
export function filterVisibleSideChats({
  activeRoomId,
  mode,
  runningRoomIds,
  sideChats,
}: {
  activeRoomId?: string;
  mode: RoomFilterMode;
  runningRoomIds: ReadonlySet<string>;
  sideChats: readonly TeamHubSideChatSummary[];
}): readonly TeamHubSideChatSummary[] {
  if (!Array.isArray(sideChats)) {
    return [];
  }
  if (sideChats.length === 0 || mode === "all" || mode === "mentions") {
    return sideChats;
  }
  if (mode === "unread") {
    const matching = sideChats.filter(
      (item) =>
        (item?.unread_message_count ?? 0) > 0 || item?.id === activeRoomId,
    );
    return matching.length > 0 ? matching : sideChats;
  }
  const matching = sideChats.filter(
    (item) =>
      Boolean(item) &&
      (isSideChatRunning(item, runningRoomIds) || item.id === activeRoomId),
  );
  return matching.length > 0 ? matching : sideChats;
}

function collapsedStorageKey(tenantId: string): string {
  return `linger:side-chat-tree-collapsed:${tenantId}`;
}

export function readCollapsedSideChatParents(
  tenantId: string,
): ReadonlySet<string> {
  try {
    const raw = window.sessionStorage.getItem(collapsedStorageKey(tenantId));
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter((entry): entry is string => typeof entry === "string"),
    );
  } catch {
    return new Set();
  }
}

export function writeCollapsedSideChatParents(
  tenantId: string,
  collapsedIds: ReadonlySet<string>,
): void {
  try {
    if (collapsedIds.size === 0) {
      window.sessionStorage.removeItem(collapsedStorageKey(tenantId));
      return;
    }
    window.sessionStorage.setItem(
      collapsedStorageKey(tenantId),
      JSON.stringify([...collapsedIds]),
    );
  } catch {
    // Expansion state remains in memory when sessionStorage is unavailable.
  }
}
