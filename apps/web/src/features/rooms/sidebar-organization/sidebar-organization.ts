import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import type { RoomFilterMode } from "../room-unread-filter";
import type { TenantRunningTask } from "../use-room-activity";
import {
  MAX_CUSTOM_SECTION_NAME_LENGTH,
  type RoomSidebarCustomSection,
  type RoomSidebarOrganization,
  type RoomSidebarSortMode,
} from "./sidebar-organization-storage";

export const BUILTIN_SECTION_IDS = {
  agents: "agents",
  all: "all",
  groups: "groups",
  pinned: "pinned",
  running: "running",
} as const;

export type SidebarSectionKind =
  | "running"
  | "pinned"
  | "custom"
  | "groups"
  | "agents"
  | "all";

export interface SidebarSectionSummary {
  /** Number of unique running background tasks plus active chat runs without tasks. */
  activeWorkCount: number;
  hasMentions: boolean;
  hasWaitingApproval: boolean;
  runningTaskCount: number;
  unreadCount: number;
}

export interface SidebarSection {
  collapsed: boolean;
  customSectionId?: string;
  id: string;
  kind: SidebarSectionKind;
  name?: string;
  rooms: TeamHubRoomListItem[];
  showHeader: boolean;
  summary: SidebarSectionSummary;
}

export function customSectionKey(sectionId: string): string {
  return `custom:${sectionId}`;
}

export function activityTimestamp(room: TeamHubRoomListItem): number {
  const value = Date.parse(room.latest_message?.created_at ?? room.created_at);
  return Number.isFinite(value) ? value : 0;
}

function effectiveActivityTimestamp(
  room: TeamHubRoomListItem,
  latestActivityByRoomId?: ReadonlyMap<string, number>,
): number {
  const base = activityTimestamp(room);
  const rolledUp = latestActivityByRoomId?.get(room.id) ?? 0;
  return rolledUp > base ? rolledUp : base;
}

function compareByRecentActivity(
  left: TeamHubRoomListItem,
  right: TeamHubRoomListItem,
  latestActivityByRoomId?: ReadonlyMap<string, number>,
): number {
  return (
    effectiveActivityTimestamp(right, latestActivityByRoomId) -
    effectiveActivityTimestamp(left, latestActivityByRoomId)
  );
}

function compareByPinnedOrder(
  left: TeamHubRoomListItem,
  right: TeamHubRoomListItem,
  pinnedIndex: ReadonlyMap<string, number>,
  latestActivityByRoomId?: ReadonlyMap<string, number>,
): number {
  const leftRank = pinnedIndex.get(left.id);
  const rightRank = pinnedIndex.get(right.id);
  if (leftRank !== undefined && rightRank !== undefined) {
    return leftRank - rightRank;
  }
  // Newly pinned rooms not yet recorded in pinnedOrder surface at the top so
  // pinning gives immediate visual confirmation.
  if (leftRank === undefined && rightRank !== undefined) return -1;
  if (leftRank !== undefined && rightRank === undefined) return 1;
  return (
    (right.pinned_at ?? "").localeCompare(left.pinned_at ?? "") ||
    compareByRecentActivity(left, right, latestActivityByRoomId)
  );
}

function compareByManualOrder(
  left: TeamHubRoomListItem,
  right: TeamHubRoomListItem,
  manualIndex: ReadonlyMap<string, number>,
  latestActivityByRoomId?: ReadonlyMap<string, number>,
): number {
  const leftRank = manualIndex.get(left.id);
  const rightRank = manualIndex.get(right.id);
  if (leftRank !== undefined && rightRank !== undefined) {
    return leftRank - rightRank;
  }
  // Ordered rooms keep their locked slots; brand-new unranked rooms append cleanly.
  if (leftRank !== undefined) return -1;
  if (rightRank !== undefined) return 1;
  return compareByRecentActivity(left, right, latestActivityByRoomId);
}

function compareByRunningPriority(
  left: TeamHubRoomListItem,
  right: TeamHubRoomListItem,
  activeActivityRoomIds: ReadonlySet<string>,
  runningTasksByRoom: ReadonlyMap<string, readonly TenantRunningTask[]>,
  fallback: (a: TeamHubRoomListItem, b: TeamHubRoomListItem) => number,
): number {
  const leftRunning = activeActivityRoomIds.has(left.id) ? 1 : 0;
  const rightRunning = activeActivityRoomIds.has(right.id) ? 1 : 0;
  if (leftRunning !== rightRunning) return rightRunning - leftRunning;

  if (leftRunning === 1) {
    const leftTasks = runningTasksByRoom.get(left.id) ?? [];
    const rightTasks = runningTasksByRoom.get(right.id) ?? [];
    const leftWaiting = leftTasks.some(
      (task) => task.status === "waiting_for_approval",
    )
      ? 1
      : 0;
    const rightWaiting = rightTasks.some(
      (task) => task.status === "waiting_for_approval",
    )
      ? 1
      : 0;
    if (leftWaiting !== rightWaiting) return rightWaiting - leftWaiting;
    if (leftTasks.length !== rightTasks.length) {
      return rightTasks.length - leftTasks.length;
    }
  }
  return fallback(left, right);
}

export function summarizeSectionActivity(
  rooms: readonly TeamHubRoomListItem[],
  runningRoomIds: ReadonlySet<string>,
  runningTasksByRoom: ReadonlyMap<string, readonly TenantRunningTask[]>,
  extraUnreadByRoomId?: ReadonlyMap<string, number>,
): SidebarSectionSummary {
  let unreadCount = 0;
  let hasMentions = false;
  let hasWaitingApproval = false;
  const seenTaskIds = new Set<string>();
  let activeChatsWithoutTasks = 0;

  for (const room of rooms) {
    if (room.unread_mention_count > 0) hasMentions = true;
    unreadCount +=
      Math.max(room.unread_message_count, room.unread_mention_count) +
      (extraUnreadByRoomId?.get(room.id) ?? 0);
    const tasks = runningTasksByRoom.get(room.id) ?? [];
    for (const task of tasks) {
      seenTaskIds.add(task.task_id);
      if (task.status === "waiting_for_approval") {
        hasWaitingApproval = true;
      }
    }
    if (tasks.length === 0 && runningRoomIds.has(room.id)) {
      activeChatsWithoutTasks += 1;
    }
  }

  return {
    activeWorkCount: seenTaskIds.size + activeChatsWithoutTasks,
    hasMentions,
    hasWaitingApproval,
    runningTaskCount: seenTaskIds.size,
    unreadCount,
  };
}

/**
 * Organizes the visible sidebar chats into collapsible sections according to
 * the user's sort mode, custom sections, manual order, and active filter.
 */
export function buildSidebarSections({
  activeActivityRoomIds,
  extraUnreadByRoomId,
  filterMode,
  latestActivityByRoomId,
  organization,
  rooms,
  runningRoomIds,
  runningTasksByRoom,
}: {
  activeActivityRoomIds: ReadonlySet<string>;
  extraUnreadByRoomId?: ReadonlyMap<string, number>;
  filterMode: RoomFilterMode;
  latestActivityByRoomId?: ReadonlyMap<string, number>;
  organization: RoomSidebarOrganization;
  rooms: readonly TeamHubRoomListItem[];
  runningRoomIds: ReadonlySet<string>;
  runningTasksByRoom: ReadonlyMap<string, readonly TenantRunningTask[]>;
}): SidebarSection[] {
  const isFiltered = filterMode !== "all";
  const pinnedIndex = new Map(
    organization.pinnedOrder.map((id, index) => [id, index]),
  );
  const manualIndex = new Map(
    organization.manualOrder.map((id, index) => [id, index]),
  );

  const customSectionByRoomId = new Map<string, string>();
  for (const section of organization.customSections) {
    for (const roomId of section.roomIds) {
      if (!customSectionByRoomId.has(roomId)) {
        customSectionByRoomId.set(roomId, section.id);
      }
    }
  }

  const runningPromoted: TeamHubRoomListItem[] = [];
  const pinnedRooms: TeamHubRoomListItem[] = [];
  const customBuckets = new Map<string, TeamHubRoomListItem[]>(
    organization.customSections.map((section) => [section.id, []]),
  );
  const groupRooms: TeamHubRoomListItem[] = [];
  const agentRooms: TeamHubRoomListItem[] = [];

  const promoteRunningTop =
    organization.sortMode === "running-first" && filterMode !== "running";

  for (const room of rooms) {
    if (promoteRunningTop && activeActivityRoomIds.has(room.id)) {
      runningPromoted.push(room);
      continue;
    }
    if (room.pinned_at) {
      pinnedRooms.push(room);
      continue;
    }
    const assignedSectionId = customSectionByRoomId.get(room.id);
    if (assignedSectionId) {
      customBuckets.get(assignedSectionId)?.push(room);
      continue;
    }
    if (room.kind === "direct") {
      agentRooms.push(room);
    } else {
      groupRooms.push(room);
    }
  }

  // Sort each bucket according to the active sort mode.
  runningPromoted.sort((left, right) =>
    compareByRunningPriority(
      left,
      right,
      activeActivityRoomIds,
      runningTasksByRoom,
      (a, b) => {
        const aPinned = a.pinned_at ? 1 : 0;
        const bPinned = b.pinned_at ? 1 : 0;
        if (aPinned !== bPinned) return bPinned - aPinned;
        return compareByRecentActivity(a, b, latestActivityByRoomId);
      },
    ),
  );

  pinnedRooms.sort((left, right) => {
    const pinnedCompare = (a: TeamHubRoomListItem, b: TeamHubRoomListItem) =>
      compareByPinnedOrder(a, b, pinnedIndex, latestActivityByRoomId);
    if (organization.sortMode === "running-first") {
      return compareByRunningPriority(
        left,
        right,
        activeActivityRoomIds,
        runningTasksByRoom,
        pinnedCompare,
      );
    }
    return pinnedCompare(left, right);
  });

  const sortDefaultBucket = (items: TeamHubRoomListItem[]) => {
    items.sort((left, right) => {
      if (organization.sortMode === "manual") {
        return compareByManualOrder(
          left,
          right,
          manualIndex,
          latestActivityByRoomId,
        );
      }
      if (organization.sortMode === "running-first") {
        return compareByRunningPriority(
          left,
          right,
          activeActivityRoomIds,
          runningTasksByRoom,
          (a, b) => compareByRecentActivity(a, b, latestActivityByRoomId),
        );
      }
      return compareByRecentActivity(left, right, latestActivityByRoomId);
    });
  };
  sortDefaultBucket(groupRooms);
  sortDefaultBucket(agentRooms);

  const sections: SidebarSection[] = [];
  const makeSection = ({
    customSectionId,
    id,
    kind,
    name,
    sectionRooms,
    showHeader,
  }: {
    customSectionId?: string;
    id: string;
    kind: SidebarSectionKind;
    name?: string;
    sectionRooms: TeamHubRoomListItem[];
    showHeader: boolean;
  }): SidebarSection => ({
    // Filtered views auto-expand matching sections so activeRoomId and matches
    // are never hidden behind a previously collapsed header.
    collapsed: isFiltered ? false : Boolean(organization.collapsedSections[id]),
    customSectionId,
    id,
    kind,
    name,
    rooms: sectionRooms,
    showHeader,
    summary: summarizeSectionActivity(
      sectionRooms,
      runningRoomIds,
      runningTasksByRoom,
      extraUnreadByRoomId,
    ),
  });

  if (runningPromoted.length > 0) {
    sections.push(
      makeSection({
        id: BUILTIN_SECTION_IDS.running,
        kind: "running",
        sectionRooms: runningPromoted,
        showHeader: true,
      }),
    );
  }

  if (pinnedRooms.length > 0) {
    sections.push(
      makeSection({
        id: BUILTIN_SECTION_IDS.pinned,
        kind: "pinned",
        sectionRooms: pinnedRooms,
        showHeader: true,
      }),
    );
  }

  let hasPinnedCustomSections = false;
  for (const custom of organization.customSections) {
    const bucket = customBuckets.get(custom.id) ?? [];
    if (isFiltered && bucket.length === 0) continue;
    if (pinnedIndex.has(customSectionKey(custom.id))) {
      hasPinnedCustomSections = true;
      continue;
    }
    const roomIndex = new Map(custom.roomIds.map((id, index) => [id, index]));
    bucket.sort((left, right) => {
      const manualCompare = (a: TeamHubRoomListItem, b: TeamHubRoomListItem) =>
        (roomIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
          (roomIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER) ||
        compareByRecentActivity(a, b, latestActivityByRoomId);
      if (organization.sortMode === "running-first") {
        return compareByRunningPriority(
          left,
          right,
          activeActivityRoomIds,
          runningTasksByRoom,
          manualCompare,
        );
      }
      return manualCompare(left, right);
    });
    sections.push(
      makeSection({
        customSectionId: custom.id,
        id: customSectionKey(custom.id),
        kind: "custom",
        name: custom.name,
        sectionRooms: bucket,
        showHeader: true,
      }),
    );
  }

  const hasOtherSectionsAbove = sections.length > 0 || hasPinnedCustomSections;
  const hasBothDefaultKinds = groupRooms.length > 0 && agentRooms.length > 0;

  if (hasBothDefaultKinds) {
    sections.push(
      makeSection({
        id: BUILTIN_SECTION_IDS.groups,
        kind: "groups",
        sectionRooms: groupRooms,
        showHeader: true,
      }),
    );
    sections.push(
      makeSection({
        id: BUILTIN_SECTION_IDS.agents,
        kind: "agents",
        sectionRooms: agentRooms,
        showHeader: true,
      }),
    );
  } else if (groupRooms.length > 0) {
    sections.push(
      makeSection({
        id: hasOtherSectionsAbove
          ? BUILTIN_SECTION_IDS.groups
          : BUILTIN_SECTION_IDS.all,
        kind: hasOtherSectionsAbove ? "groups" : "all",
        sectionRooms: groupRooms,
        showHeader: hasOtherSectionsAbove,
      }),
    );
  } else if (agentRooms.length > 0) {
    sections.push(
      makeSection({
        id: hasOtherSectionsAbove
          ? BUILTIN_SECTION_IDS.agents
          : BUILTIN_SECTION_IDS.all,
        kind: hasOtherSectionsAbove ? "agents" : "all",
        sectionRooms: agentRooms,
        showHeader: hasOtherSectionsAbove,
      }),
    );
  }

  return sections;
}

/** Finds which custom section currently owns a Room, if any. */
export function findRoomCustomSectionId(
  organization: RoomSidebarOrganization,
  roomId: string,
): string | null {
  for (const section of organization.customSections) {
    if (section.roomIds.includes(roomId)) return section.id;
  }
  return null;
}

export function setSidebarSortMode(
  organization: RoomSidebarOrganization,
  sortMode: RoomSidebarSortMode,
  currentUnpinnedOrder?: readonly string[],
): RoomSidebarOrganization {
  if (sortMode === "manual" && organization.manualOrder.length === 0) {
    return {
      ...organization,
      manualOrder: [...(currentUnpinnedOrder ?? [])],
      sortMode,
    };
  }
  return { ...organization, sortMode };
}

export function toggleSidebarSectionCollapsed(
  organization: RoomSidebarOrganization,
  sectionId: string,
): RoomSidebarOrganization {
  const nextCollapsed = { ...organization.collapsedSections };
  if (nextCollapsed[sectionId]) {
    delete nextCollapsed[sectionId];
  } else {
    nextCollapsed[sectionId] = true;
  }
  return {
    ...organization,
    collapsedSections: nextCollapsed,
  };
}

export function hasDuplicateSectionName(
  organization: RoomSidebarOrganization,
  name: string,
  ignoreSectionId?: string,
): boolean {
  const candidate = name.trim().toLocaleLowerCase();
  if (!candidate) return false;
  return organization.customSections.some(
    (section) =>
      section.id !== ignoreSectionId &&
      section.name.trim().toLocaleLowerCase() === candidate,
  );
}

export function createCustomSection(
  organization: RoomSidebarOrganization,
  rawName: string,
  options: { id?: string; initialRoomId?: string } = {},
): {
  organization: RoomSidebarOrganization;
  section: RoomSidebarCustomSection;
} | null {
  const name = rawName.trim().slice(0, MAX_CUSTOM_SECTION_NAME_LENGTH);
  if (!name) return null;
  const id =
    options.id?.trim() ||
    `sec_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const initialRoomId = options.initialRoomId?.trim();
  const existingSections = initialRoomId
    ? organization.customSections.map((section) => ({
        ...section,
        roomIds: section.roomIds.filter((roomId) => roomId !== initialRoomId),
      }))
    : organization.customSections;
  const section: RoomSidebarCustomSection = {
    id,
    name,
    roomIds: initialRoomId ? [initialRoomId] : [],
  };
  return {
    organization: {
      ...organization,
      customSections: [...existingSections, section],
    },
    section,
  };
}

export function renameCustomSection(
  organization: RoomSidebarOrganization,
  sectionId: string,
  rawName: string,
): RoomSidebarOrganization {
  const name = rawName.trim().slice(0, MAX_CUSTOM_SECTION_NAME_LENGTH);
  if (!name) return organization;
  return {
    ...organization,
    customSections: organization.customSections.map((section) =>
      section.id === sectionId ? { ...section, name } : section,
    ),
  };
}

/**
 * Deletes a custom section and releases its Rooms back to default sections.
 * Never deletes any Room or Message.
 */
export function deleteCustomSection(
  organization: RoomSidebarOrganization,
  sectionId: string,
): RoomSidebarOrganization {
  const sectionKey = customSectionKey(sectionId);
  const nextCollapsed = { ...organization.collapsedSections };
  delete nextCollapsed[sectionKey];
  return {
    ...organization,
    collapsedSections: nextCollapsed,
    customSections: organization.customSections.filter(
      (section) => section.id !== sectionId,
    ),
    pinnedOrder: organization.pinnedOrder.filter((key) => key !== sectionKey),
  };
}

/**
 * Reorders one custom section relative to another inside
 * `organization.customSections` while preserving off-screen, filtered,
 * hidden, or pinned custom sections in their relative order.
 */
export function reorderCustomSections(
  organization: RoomSidebarOrganization,
  params: {
    readonly position: "before" | "after";
    readonly sourceSectionId: string;
    readonly targetSectionId: string;
  },
): RoomSidebarOrganization {
  const { position, sourceSectionId, targetSectionId } = params;
  if (
    !sourceSectionId ||
    !targetSectionId ||
    sourceSectionId === targetSectionId
  ) {
    return organization;
  }
  const sourceSection = organization.customSections.find(
    (section) => section.id === sourceSectionId,
  );
  if (!sourceSection) return organization;
  const withoutSource = organization.customSections.filter(
    (section) => section.id !== sourceSectionId,
  );
  const targetIndex = withoutSource.findIndex(
    (section) => section.id === targetSectionId,
  );
  if (targetIndex === -1) return organization;
  const insertIndex = position === "before" ? targetIndex : targetIndex + 1;
  const nextSections = [...withoutSource];
  nextSections.splice(insertIndex, 0, sourceSection);

  const unchanged = nextSections.every(
    (section, index) => section.id === organization.customSections[index]?.id,
  );
  if (unchanged) return organization;

  return {
    ...organization,
    customSections: nextSections,
  };
}

/** Moves a custom section one visible slot up or down among unpinned custom sections. */
export function shiftCustomSection(
  organization: RoomSidebarOrganization,
  params: {
    readonly direction: "up" | "down";
    readonly sectionId: string;
    readonly visibleCustomSectionIds: readonly string[];
  },
): RoomSidebarOrganization {
  const index = params.visibleCustomSectionIds.indexOf(params.sectionId);
  if (index === -1) return organization;
  const targetIndex = params.direction === "up" ? index - 1 : index + 1;
  const targetSectionId = params.visibleCustomSectionIds[targetIndex];
  if (!targetSectionId) return organization;
  return reorderCustomSections(organization, {
    position: params.direction === "up" ? "before" : "after",
    sourceSectionId: params.sectionId,
    targetSectionId,
  });
}

/**
 * Assigns a Room to a custom section (at an optional target Room/edge), or
 * removes it from custom sections when targetSectionId is null.
 */
export function assignRoomToCustomSection(
  organization: RoomSidebarOrganization,
  roomId: string,
  targetSectionId: string | null,
  placement?: { position: "before" | "after"; targetRoomId: string },
): RoomSidebarOrganization {
  const cleanedSections = organization.customSections.map((section) => ({
    ...section,
    roomIds: section.roomIds.filter((id) => id !== roomId),
  }));
  if (targetSectionId === null) {
    return {
      ...organization,
      customSections: cleanedSections,
    };
  }
  const exists = cleanedSections.some(
    (section) => section.id === targetSectionId,
  );
  if (!exists) return organization;

  const nextSections = cleanedSections.map((section) => {
    if (section.id !== targetSectionId) return section;
    const nextRoomIds = [...section.roomIds];
    if (placement) {
      const targetIndex = nextRoomIds.indexOf(placement.targetRoomId);
      if (targetIndex !== -1) {
        const insertIndex =
          placement.position === "before" ? targetIndex : targetIndex + 1;
        nextRoomIds.splice(insertIndex, 0, roomId);
        return { ...section, roomIds: nextRoomIds };
      }
    }
    nextRoomIds.push(roomId);
    return { ...section, roomIds: nextRoomIds };
  });

  // Expand target custom section if collapsed so the user sees where it landed.
  const nextCollapsed = { ...organization.collapsedSections };
  delete nextCollapsed[customSectionKey(targetSectionId)];

  return {
    ...organization,
    collapsedSections: nextCollapsed,
    customSections: nextSections,
  };
}

function mergeOrderWithVisible(
  storedOrder: readonly string[],
  visibleIds: readonly string[],
): string[] {
  const visibleSet = new Set(visibleIds);
  const tail = storedOrder.filter((id) => !visibleSet.has(id));
  return [...visibleIds, ...tail];
}

function moveInList(
  ids: readonly string[],
  sourceId: string,
  targetId: string,
  position: "before" | "after",
): string[] {
  if (sourceId === targetId) return [...ids];
  const withoutSource = ids.filter((id) => id !== sourceId);
  const targetIndex = withoutSource.indexOf(targetId);
  if (targetIndex === -1) return [...ids];
  const insertIndex = position === "before" ? targetIndex : targetIndex + 1;
  withoutSource.splice(insertIndex, 0, sourceId);
  return withoutSource;
}

/**
 * Reorders one Room relative to another inside a section, returning the next
 * organization state and whether sortMode transitioned into manual order.
 */
export function reorderRoomInSection(
  organization: RoomSidebarOrganization,
  params: {
    allVisibleUnpinnedIds: readonly string[];
    customSectionId?: string;
    position: "before" | "after";
    sectionKind: SidebarSectionKind;
    sectionRoomIds: readonly string[];
    sourceRoomId: string;
    targetRoomId: string;
  },
): {
  organization: RoomSidebarOrganization;
  switchedToManual: boolean;
} {
  const {
    allVisibleUnpinnedIds,
    customSectionId,
    position,
    sectionKind,
    sectionRoomIds,
    sourceRoomId,
    targetRoomId,
  } = params;
  if (sourceRoomId === targetRoomId) {
    return { organization, switchedToManual: false };
  }

  if (sectionKind === "pinned") {
    const base = mergeOrderWithVisible(
      organization.pinnedOrder,
      sectionRoomIds,
    );
    const nextPinnedOrder = moveInList(
      base,
      sourceRoomId,
      targetRoomId,
      position,
    );
    const switchedToManual = organization.sortMode === "running-first";
    return {
      organization: {
        ...organization,
        manualOrder:
          switchedToManual && organization.manualOrder.length === 0
            ? [...allVisibleUnpinnedIds]
            : organization.manualOrder,
        pinnedOrder: nextPinnedOrder,
        sortMode: switchedToManual ? "manual" : organization.sortMode,
      },
      switchedToManual,
    };
  }

  if (sectionKind === "custom" && customSectionId) {
    const targetSection = organization.customSections.find(
      (section) => section.id === customSectionId,
    );
    if (!targetSection) {
      return { organization, switchedToManual: false };
    }
    const base = mergeOrderWithVisible(targetSection.roomIds, sectionRoomIds);
    const nextRoomIds = moveInList(base, sourceRoomId, targetRoomId, position);
    const cleaned = organization.customSections.map((section) =>
      section.id === customSectionId
        ? { ...section, roomIds: nextRoomIds }
        : {
            ...section,
            roomIds: section.roomIds.filter((id) => id !== sourceRoomId),
          },
    );
    const nextCollapsed = { ...organization.collapsedSections };
    delete nextCollapsed[customSectionKey(customSectionId)];
    const switchedToManual = organization.sortMode === "running-first";
    return {
      organization: {
        ...organization,
        collapsedSections: nextCollapsed,
        customSections: cleaned,
        manualOrder:
          switchedToManual && organization.manualOrder.length === 0
            ? [...allVisibleUnpinnedIds]
            : organization.manualOrder,
        sortMode: switchedToManual ? "manual" : organization.sortMode,
      },
      switchedToManual,
    };
  }

  // Reordering in default sections (groups / agents / all) or running section:
  // remove source from any custom section if dragged out, switch sortMode to
  // manual if needed, and update manualOrder.
  const withoutCustom = assignRoomToCustomSection(
    organization,
    sourceRoomId,
    null,
  );
  const baseManual = mergeOrderWithVisible(
    withoutCustom.manualOrder,
    allVisibleUnpinnedIds,
  );
  const nextManualOrder = moveInList(
    baseManual,
    sourceRoomId,
    targetRoomId,
    position,
  );
  const switchedToManual = withoutCustom.sortMode !== "manual";
  return {
    organization: {
      ...withoutCustom,
      manualOrder: nextManualOrder,
      sortMode: "manual",
    },
    switchedToManual,
  };
}

/** Moves a Room one slot up or down within its current section. */
export function shiftRoomInSection(
  organization: RoomSidebarOrganization,
  params: {
    allVisibleUnpinnedIds: readonly string[];
    customSectionId?: string;
    direction: "up" | "down";
    roomId: string;
    sectionKind: SidebarSectionKind;
    sectionRoomIds: readonly string[];
  },
): {
  organization: RoomSidebarOrganization;
  switchedToManual: boolean;
} {
  const index = params.sectionRoomIds.indexOf(params.roomId);
  if (index === -1) return { organization, switchedToManual: false };
  const targetIndex = params.direction === "up" ? index - 1 : index + 1;
  const targetRoomId = params.sectionRoomIds[targetIndex];
  if (!targetRoomId) return { organization, switchedToManual: false };

  return reorderRoomInSection(organization, {
    allVisibleUnpinnedIds: params.allVisibleUnpinnedIds,
    customSectionId: params.customSectionId,
    position: params.direction === "up" ? "before" : "after",
    sectionKind: params.sectionKind,
    sectionRoomIds: params.sectionRoomIds,
    sourceRoomId: params.roomId,
    targetRoomId,
  });
}
