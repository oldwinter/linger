import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import type { RoomFilterMode } from "../room-unread-filter";
import type { BuiltinVisibilitySectionId } from "../sidebar-stream-lingerx/sidebar-stream-storage";
import type { TenantRunningTask } from "../use-room-activity";
import {
  activityTimestamp,
  BUILTIN_SECTION_IDS,
  customSectionKey,
  summarizeSectionActivity,
  toggleSidebarSectionCollapsed,
  type SidebarSection,
} from "./sidebar-organization";
import type {
  RoomSidebarCustomSection,
  RoomSidebarOrganization,
} from "./sidebar-organization-storage";

const CUSTOM_SECTION_PREFIX = "custom:";

/** True when a `pinnedOrder` key identifies a pinned custom sidebar section. */
export function isPinnedCustomSectionKey(key: string): boolean {
  return (
    key.startsWith(CUSTOM_SECTION_PREFIX) &&
    key.length > CUSTOM_SECTION_PREFIX.length
  );
}

/** Extracts the custom section ID from a `custom:<id>` key, or null otherwise. */
export function parsePinnedCustomSectionId(key: string): string | null {
  if (!isPinnedCustomSectionKey(key)) return null;
  const id = key.slice(CUSTOM_SECTION_PREFIX.length).trim();
  return id.length > 0 ? id : null;
}

/** True when the given custom section is currently pinned in `pinnedOrder`. */
export function isCustomSectionPinned(
  organization: RoomSidebarOrganization,
  sectionId: string,
): boolean {
  const key = customSectionKey(sectionId);
  return organization.pinnedOrder.includes(key);
}

/**
 * Toggles whether a custom section is pinned into the unified top Pinned
 * section, reusing the cloud-synced `organization.pinnedOrder` array.
 */
export function toggleCustomSectionPinned(
  organization: RoomSidebarOrganization,
  sectionId: string,
): RoomSidebarOrganization {
  const key = customSectionKey(sectionId);
  const alreadyPinned = organization.pinnedOrder.includes(key);
  if (alreadyPinned) {
    return {
      ...organization,
      pinnedOrder: organization.pinnedOrder.filter((entry) => entry !== key),
    };
  }
  const exists = organization.customSections.some(
    (section) => section.id === sectionId,
  );
  if (!exists) return organization;
  return {
    ...organization,
    pinnedOrder: [
      key,
      ...organization.pinnedOrder.filter((entry) => entry !== key),
    ],
  };
}

export type GlobalPinnedEntry =
  | {
      readonly kind: "room";
      readonly key: string;
      readonly room: TeamHubRoomListItem;
    }
  | {
      readonly customSection: RoomSidebarCustomSection;
      readonly kind: "custom_section";
      readonly key: string;
      readonly section: SidebarSection;
    };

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

/**
 * Builds the ordered list of cross-type entries for the unified top Pinned
 * section: pinned Group Rooms, pinned Direct Agent Rooms, and pinned Custom
 * Sections, ordered strictly by `organization.pinnedOrder`.
 */
export function buildGlobalPinnedEntries({
  activeActivityRoomIds,
  allowRunningPromotion = true,
  extraUnreadByRoomId,
  filterMode,
  latestActivityByRoomId,
  organization,
  rooms,
  runningRoomIds,
  runningTasksByRoom,
}: {
  readonly activeActivityRoomIds: ReadonlySet<string>;
  readonly allowRunningPromotion?: boolean;
  readonly extraUnreadByRoomId?: ReadonlyMap<string, number>;
  readonly filterMode: RoomFilterMode;
  readonly latestActivityByRoomId?: ReadonlyMap<string, number>;
  readonly organization: RoomSidebarOrganization;
  readonly rooms: readonly TeamHubRoomListItem[];
  readonly runningRoomIds: ReadonlySet<string>;
  readonly runningTasksByRoom: ReadonlyMap<
    string,
    readonly TenantRunningTask[]
  >;
}): GlobalPinnedEntry[] {
  const isFiltered = filterMode !== "all";
  const promoteRunningTop =
    allowRunningPromotion &&
    organization.sortMode === "running-first" &&
    filterMode !== "running";
  const pinnedIndex = new Map(
    organization.pinnedOrder.map((key, index) => [key, index]),
  );

  const pinnedCustomSectionIds = new Set<string>();
  for (const custom of organization.customSections) {
    if (pinnedIndex.has(customSectionKey(custom.id))) {
      pinnedCustomSectionIds.add(custom.id);
    }
  }

  const customSectionByRoomId = new Map<string, string>();
  for (const custom of organization.customSections) {
    for (const roomId of custom.roomIds) {
      if (!customSectionByRoomId.has(roomId)) {
        customSectionByRoomId.set(roomId, custom.id);
      }
    }
  }

  const pinnedRooms: TeamHubRoomListItem[] = [];
  const customBuckets = new Map<string, TeamHubRoomListItem[]>(
    [...pinnedCustomSectionIds].map((id) => [id, []]),
  );

  for (const room of rooms) {
    if (promoteRunningTop && activeActivityRoomIds.has(room.id)) {
      continue;
    }
    if (room.pinned_at) {
      pinnedRooms.push(room);
      continue;
    }
    const assignedSectionId = customSectionByRoomId.get(room.id);
    if (assignedSectionId && pinnedCustomSectionIds.has(assignedSectionId)) {
      customBuckets.get(assignedSectionId)?.push(room);
    }
  }

  const entries: GlobalPinnedEntry[] = pinnedRooms.map((room) => ({
    key: room.id,
    kind: "room",
    room,
  }));

  for (const custom of organization.customSections) {
    if (!pinnedCustomSectionIds.has(custom.id)) continue;
    const bucket = customBuckets.get(custom.id) ?? [];
    if (isFiltered && bucket.length === 0) continue;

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

    const sectionKey = customSectionKey(custom.id);
    entries.push({
      customSection: custom,
      key: sectionKey,
      kind: "custom_section",
      section: {
        collapsed: isFiltered
          ? false
          : Boolean(organization.collapsedSections[sectionKey]),
        customSectionId: custom.id,
        id: sectionKey,
        kind: "custom",
        name: custom.name,
        rooms: bucket,
        showHeader: true,
        summary: summarizeSectionActivity(
          bucket,
          runningRoomIds,
          runningTasksByRoom,
          extraUnreadByRoomId,
        ),
      },
    });
  }

  entries.sort((left, right) => {
    const leftRank = pinnedIndex.get(left.key);
    const rightRank = pinnedIndex.get(right.key);
    if (leftRank !== undefined && rightRank !== undefined) {
      return leftRank - rightRank;
    }
    if (leftRank === undefined && rightRank !== undefined) return -1;
    if (leftRank !== undefined && rightRank === undefined) return 1;
    if (left.kind === "room" && right.kind === "room") {
      return (
        (right.room.pinned_at ?? "").localeCompare(left.room.pinned_at ?? "") ||
        compareByRecentActivity(left.room, right.room, latestActivityByRoomId)
      );
    }
    return left.key.localeCompare(right.key);
  });

  return entries;
}

/**
 * Reorders any two entries (pinned Rooms and pinned Custom Sections) inside
 * `organization.pinnedOrder` while keeping off-screen/filtered keys intact.
 */
export function reorderGlobalPinnedEntries(
  organization: RoomSidebarOrganization,
  params: {
    readonly allVisibleUnpinnedIds: readonly string[];
    readonly entryKeys: readonly string[];
    readonly position: "before" | "after";
    readonly sourceKey: string;
    readonly targetKey: string;
  },
): {
  readonly organization: RoomSidebarOrganization;
  readonly switchedToManual: boolean;
} {
  const { allVisibleUnpinnedIds, entryKeys, position, sourceKey, targetKey } =
    params;
  if (sourceKey === targetKey) {
    return { organization, switchedToManual: false };
  }

  const visibleSet = new Set(entryKeys);
  const tail = organization.pinnedOrder.filter((key) => !visibleSet.has(key));
  const base = [...entryKeys, ...tail];
  const withoutSource = base.filter((key) => key !== sourceKey);
  const targetIndex = withoutSource.indexOf(targetKey);
  if (targetIndex === -1) {
    return { organization, switchedToManual: false };
  }
  const insertIndex = position === "before" ? targetIndex : targetIndex + 1;
  withoutSource.splice(insertIndex, 0, sourceKey);

  const switchedToManual = organization.sortMode === "running-first";
  return {
    organization: {
      ...organization,
      manualOrder:
        switchedToManual && organization.manualOrder.length === 0
          ? [...allVisibleUnpinnedIds]
          : organization.manualOrder,
      pinnedOrder: withoutSource,
      sortMode: switchedToManual ? "manual" : organization.sortMode,
    },
    switchedToManual,
  };
}

/**
 * Returns all Rooms currently owned by the unified Pinned section (pinned
 * Rooms plus member Rooms of pinned Custom Sections) for activity rollups and
 * hidden-section active-room protection.
 */
export function collectGlobalPinnedOwnedRooms(
  entries: readonly GlobalPinnedEntry[],
): TeamHubRoomListItem[] {
  const seen = new Set<string>();
  const rooms: TeamHubRoomListItem[] = [];
  for (const entry of entries) {
    if (entry.kind === "room") {
      if (!seen.has(entry.room.id)) {
        seen.add(entry.room.id);
        rooms.push(entry.room);
      }
    } else {
      for (const room of entry.section.rooms) {
        if (!seen.has(room.id)) {
          seen.add(room.id);
          rooms.push(room);
        }
      }
    }
  }
  return rooms;
}

/**
 * Returns the Room IDs that must be deduplicated out of lower Status-view
 * buckets so every Room link and `data-testid` in the sidebar DOM is unique:
 * all pinned Rooms plus member Rooms currently displayed inside expanded pinned
 * custom sections.
 */
export function collectGlobalPinnedStatusDedupIds(
  entries: readonly GlobalPinnedEntry[],
  pinnedSectionCollapsed: boolean,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "room") {
      ids.add(entry.room.id);
    } else if (!pinnedSectionCollapsed && !entry.section.collapsed) {
      for (const room of entry.section.rooms) {
        ids.add(room.id);
      }
    }
  }
  return ids;
}

/** Builds the synthetic top-level `pinned` SidebarSection, or null when empty. */
export function buildGlobalPinnedSidebarSection({
  effectiveRunningTasksByRoom,
  entries,
  extraUnreadByRoomId,
  filterMode,
  organization,
  runningRooms,
}: {
  readonly effectiveRunningTasksByRoom: ReadonlyMap<
    string,
    readonly TenantRunningTask[]
  >;
  readonly entries: readonly GlobalPinnedEntry[];
  readonly extraUnreadByRoomId?: ReadonlyMap<string, number>;
  readonly filterMode: RoomFilterMode;
  readonly organization: RoomSidebarOrganization;
  readonly runningRooms: ReadonlySet<string>;
}): SidebarSection | null {
  if (entries.length === 0) return null;
  const ownedRooms = collectGlobalPinnedOwnedRooms(entries);
  return {
    collapsed:
      filterMode !== "all"
        ? false
        : Boolean(organization.collapsedSections[BUILTIN_SECTION_IDS.pinned]),
    id: BUILTIN_SECTION_IDS.pinned,
    kind: "pinned",
    rooms: ownedRooms,
    showHeader: true,
    summary: summarizeSectionActivity(
      ownedRooms,
      runningRooms,
      effectiveRunningTasksByRoom,
      extraUnreadByRoomId,
    ),
  };
}

/** Replaces any legacy `pinned` section with the unified global pinned section. */
export function mergeGlobalPinnedIntoSections(
  sections: readonly SidebarSection[],
  globalPinnedSidebarSection: SidebarSection | null,
): SidebarSection[] {
  const withoutPinned = sections.filter((section) => section.kind !== "pinned");
  if (!globalPinnedSidebarSection) return withoutPinned;
  const runningIndex = withoutPinned.findIndex(
    (section) => section.kind === "running",
  );
  if (runningIndex === -1) {
    return [globalPinnedSidebarSection, ...withoutPinned];
  }
  return [
    ...withoutPinned.slice(0, runningIndex + 1),
    globalPinnedSidebarSection,
    ...withoutPinned.slice(runningIndex + 1),
  ];
}

/**
 * Collects both unpinned custom sections and pinned custom sections so
 * folder-level Needs-You summaries stay consistent across both locations.
 */
export function collectCustomSectionsWithPinned(
  sections: readonly SidebarSection[],
  globalPinnedEntries: readonly GlobalPinnedEntry[],
): SidebarSection[] {
  const result: SidebarSection[] = [];
  for (const section of sections) {
    if (section.kind === "custom") result.push(section);
  }
  for (const entry of globalPinnedEntries) {
    if (entry.kind === "custom_section") result.push(entry.section);
  }
  return result;
}

/**
 * Computes Customize Sidebar Sections counts and active-section markers
 * accounting for cross-type global pinned entries and pinned custom sections.
 */
export function buildSidebarCustomizePopoverData({
  activeRoomId,
  archivedChats,
  customSections,
  effectiveActiveParentRoomId,
  effectiveSections,
  globalPinnedEntries,
  sections,
  snoozedCount,
}: {
  readonly activeRoomId?: string;
  readonly archivedChats: readonly TeamHubRoomListItem[];
  readonly customSections: readonly RoomSidebarCustomSection[];
  readonly effectiveActiveParentRoomId?: string;
  readonly effectiveSections: readonly SidebarSection[];
  readonly globalPinnedEntries: readonly GlobalPinnedEntry[];
  readonly sections: readonly SidebarSection[];
  readonly snoozedCount: number;
}) {
  const counts: Record<BuiltinVisibilitySectionId, number> = {
    agents: 0,
    archived: archivedChats.length,
    groups: 0,
    pinned: globalPinnedEntries.length,
    running: 0,
    snoozed: snoozedCount,
  };
  const isActiveMatch = (roomId: string) =>
    (Boolean(activeRoomId) && roomId === activeRoomId) ||
    (Boolean(effectiveActiveParentRoomId) &&
      roomId === effectiveActiveParentRoomId);
  let activeBuiltinSectionId: BuiltinVisibilitySectionId | null = null;

  for (const section of effectiveSections) {
    if (section.kind === "running") {
      counts.running += section.rooms.length;
      if (section.rooms.some((room) => isActiveMatch(room.id))) {
        activeBuiltinSectionId = "running";
      }
    } else if (section.kind === "pinned") {
      if (section.rooms.some((room) => isActiveMatch(room.id))) {
        activeBuiltinSectionId = "pinned";
      }
    } else if (section.kind === "groups") {
      counts.groups += section.rooms.length;
      if (section.rooms.some((room) => isActiveMatch(room.id))) {
        activeBuiltinSectionId = "groups";
      }
    } else if (section.kind === "agents") {
      counts.agents += section.rooms.length;
      if (section.rooms.some((room) => isActiveMatch(room.id))) {
        activeBuiltinSectionId = "agents";
      }
    } else if (section.kind === "all") {
      for (const room of section.rooms) {
        const target: BuiltinVisibilitySectionId =
          room.kind === "direct" ? "agents" : "groups";
        counts[target] += 1;
        if (isActiveMatch(room.id)) {
          activeBuiltinSectionId = target;
        }
      }
    }
  }

  if (
    !activeBuiltinSectionId &&
    archivedChats.some((room) => isActiveMatch(room.id))
  ) {
    activeBuiltinSectionId = "archived";
  }

  const sectionByCustomId = new Map<string, SidebarSection>();
  for (const section of sections) {
    if (section.kind === "custom" && section.customSectionId) {
      sectionByCustomId.set(section.customSectionId, section);
    }
  }
  for (const entry of globalPinnedEntries) {
    if (entry.kind === "custom_section") {
      sectionByCustomId.set(entry.customSection.id, entry.section);
    }
  }
  const customOptions = customSections.map((custom) => {
    const matched = sectionByCustomId.get(custom.id);
    const roomList = matched?.rooms ?? [];
    return {
      containsActive: roomList.some((room) => isActiveMatch(room.id)),
      id: customSectionKey(custom.id),
      name: custom.name,
      roomCount: roomList.length,
    };
  });

  return {
    activeBuiltinSectionId,
    builtinCounts: counts,
    customSections: customOptions,
  };
}

/**
 * Expands any collapsed section (including a collapsed pinned custom section
 * inside the top Pinned section) containing `sectionLookupId`.
 */
export function expandCollapsedSectionsForReveal(
  organization: RoomSidebarOrganization,
  sections: readonly SidebarSection[],
  globalPinnedEntries: readonly GlobalPinnedEntry[],
  sectionLookupId: string,
): RoomSidebarOrganization {
  const containingSection = sections.find(
    (section) =>
      section.collapsed &&
      section.rooms.some((room) => room.id === sectionLookupId),
  );
  const containingPinnedCustom = globalPinnedEntries.find(
    (entry) =>
      entry.kind === "custom_section" &&
      entry.section.collapsed &&
      entry.section.rooms.some((room) => room.id === sectionLookupId),
  );
  let next = organization;
  if (containingSection && next.collapsedSections[containingSection.id]) {
    next = toggleSidebarSectionCollapsed(next, containingSection.id);
  }
  if (
    containingPinnedCustom?.kind === "custom_section" &&
    next.collapsedSections[containingPinnedCustom.section.id]
  ) {
    next = toggleSidebarSectionCollapsed(
      next,
      containingPinnedCustom.section.id,
    );
  }
  return next;
}
