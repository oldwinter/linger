import {
  type DragEvent,
  type MouseEvent,
  useCallback,
  useMemo,
  useState,
} from "react";

import { isEditableContextMenuTarget } from "@/components/ui/action-menu";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";

import type { ContextMenuPoint } from "../room-nav-actions";
import type { RoomFilterMode } from "../room-unread-filter";
import type { SidebarViewMode } from "../sidebar-stream-lingerx/sidebar-stream-storage";
import type { TenantRunningTask } from "../use-room-activity";
import {
  buildGlobalPinnedEntries,
  buildGlobalPinnedSidebarSection,
  collectGlobalPinnedStatusDedupIds,
  isPinnedCustomSectionKey,
  mergeGlobalPinnedIntoSections,
  reorderGlobalPinnedEntries,
  toggleCustomSectionPinned,
} from "./global-pinned-lingerx";
import {
  assignRoomToCustomSection,
  BUILTIN_SECTION_IDS,
  reorderCustomSections,
  reorderRoomInSection,
  shiftCustomSection,
  shiftRoomInSection,
  type SidebarSection,
} from "./sidebar-organization";
import type { RoomSidebarOrganization } from "./sidebar-organization-storage";
import { useSidebarDragDrop } from "./use-sidebar-drag-drop";

const EMPTY_ID_SET: ReadonlySet<string> = new Set();

export interface OpenCustomSectionMenuState {
  readonly accountId: string | undefined;
  readonly anchorPoint: ContextMenuPoint | null;
  readonly sectionId: string;
  readonly tenantId: string;
}

/**
 * Encapsulates K3b unified global pinned sidebar state, status-view dedup,
 * tenant/account-scoped custom section context menu state, and pinned reorder
 * helpers so `RoomSecondaryNavigation` stays compact and within ratchet bounds.
 */
export function useGlobalPinnedSidebar({
  accountId,
  activeActivityRoomIds,
  activeRoomId,
  canPinOnServer,
  effectiveActiveParentRoomId,
  effectiveRunningTasksByRoom,
  extraUnreadByRoomId,
  filterMode,
  hiddenSectionIds,
  latestActivityByRoomId,
  onClearRoomMenu,
  onPinRoom,
  onSwitchedToManual,
  organization,
  runningRooms,
  sections,
  shownChats,
  tenantId,
  updateOrganization,
  viewMode,
}: {
  readonly accountId: string | undefined;
  readonly activeActivityRoomIds: ReadonlySet<string>;
  readonly activeRoomId?: string;
  readonly canPinOnServer: boolean;
  readonly effectiveActiveParentRoomId?: string;
  readonly effectiveRunningTasksByRoom: ReadonlyMap<
    string,
    readonly TenantRunningTask[]
  >;
  readonly extraUnreadByRoomId?: ReadonlyMap<string, number>;
  readonly filterMode: RoomFilterMode;
  readonly hiddenSectionIds: readonly string[];
  readonly latestActivityByRoomId?: ReadonlyMap<string, number>;
  readonly onClearRoomMenu: () => void;
  readonly onPinRoom: (params: { pinned: boolean; roomId: string }) => void;
  readonly onSwitchedToManual: () => void;
  readonly organization: RoomSidebarOrganization;
  readonly runningRooms: ReadonlySet<string>;
  readonly sections: readonly SidebarSection[];
  readonly shownChats: readonly TeamHubRoomListItem[];
  readonly tenantId: string;
  readonly updateOrganization: (
    updater: (current: RoomSidebarOrganization) => RoomSidebarOrganization,
  ) => void;
  readonly viewMode: SidebarViewMode;
}) {
  const [rawCustomSectionMenu, setRawCustomSectionMenu] =
    useState<OpenCustomSectionMenuState | null>(null);
  const openCustomSectionMenu =
    rawCustomSectionMenu?.tenantId === tenantId &&
    rawCustomSectionMenu.accountId === accountId
      ? rawCustomSectionMenu
      : null;

  const closeCustomSectionMenu = useCallback(() => {
    setRawCustomSectionMenu(null);
  }, []);

  const handleCustomSectionContextMenu = useCallback(
    (event: MouseEvent<HTMLDivElement>, sectionId: string) => {
      if (
        event.defaultPrevented ||
        event.shiftKey ||
        isEditableContextMenuTarget(event.target)
      ) {
        return;
      }
      if (window.getSelection()?.toString()) return;
      event.preventDefault();
      onClearRoomMenu();
      const isKeyboard = event.clientX === 0 && event.clientY === 0;
      setRawCustomSectionMenu({
        accountId,
        anchorPoint: isKeyboard ? null : { x: event.clientX, y: event.clientY },
        sectionId,
        tenantId,
      });
    },
    [accountId, onClearRoomMenu, tenantId],
  );

  const handleToggleCustomSectionPin = useCallback(
    (sectionId: string) => {
      updateOrganization((current) =>
        toggleCustomSectionPinned(current, sectionId),
      );
    },
    [updateOrganization],
  );

  const globalPinnedEntries = useMemo(
    () =>
      buildGlobalPinnedEntries({
        activeActivityRoomIds,
        allowRunningPromotion: viewMode !== "status",
        extraUnreadByRoomId,
        filterMode,
        latestActivityByRoomId,
        organization,
        rooms: shownChats,
        runningRoomIds: runningRooms,
        runningTasksByRoom: effectiveRunningTasksByRoom,
      }),
    [
      activeActivityRoomIds,
      effectiveRunningTasksByRoom,
      extraUnreadByRoomId,
      filterMode,
      latestActivityByRoomId,
      organization,
      runningRooms,
      shownChats,
      viewMode,
    ],
  );

  const visibleGlobalPinnedEntries = useMemo(() => {
    if (viewMode === "status" || hiddenSectionIds.length === 0) {
      return globalPinnedEntries;
    }
    const hiddenSet = new Set(hiddenSectionIds);
    const hasActiveRoom = (rooms: readonly TeamHubRoomListItem[]) =>
      rooms.some(
        (room) =>
          (Boolean(activeRoomId) && room.id === activeRoomId) ||
          (Boolean(effectiveActiveParentRoomId) &&
            room.id === effectiveActiveParentRoomId),
      );
    return globalPinnedEntries.filter((entry) => {
      if (entry.kind !== "custom_section") return true;
      if (!hiddenSet.has(entry.section.id)) return true;
      return hasActiveRoom(entry.section.rooms);
    });
  }, [
    activeRoomId,
    effectiveActiveParentRoomId,
    globalPinnedEntries,
    hiddenSectionIds,
    viewMode,
  ]);

  const globalPinnedEntryKeys = useMemo(
    () => visibleGlobalPinnedEntries.map((entry) => entry.key),
    [visibleGlobalPinnedEntries],
  );

  const globalPinnedRoomIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of visibleGlobalPinnedEntries) {
      if (entry.kind === "room") ids.add(entry.room.id);
    }
    return ids;
  }, [visibleGlobalPinnedEntries]);

  const globalPinnedSidebarSection = useMemo(
    () =>
      buildGlobalPinnedSidebarSection({
        effectiveRunningTasksByRoom,
        entries: visibleGlobalPinnedEntries,
        extraUnreadByRoomId,
        filterMode,
        organization,
        runningRooms,
      }),
    [
      effectiveRunningTasksByRoom,
      extraUnreadByRoomId,
      filterMode,
      organization,
      runningRooms,
      visibleGlobalPinnedEntries,
    ],
  );

  const effectiveSections = useMemo(
    () => mergeGlobalPinnedIntoSections(sections, globalPinnedSidebarSection),
    [globalPinnedSidebarSection, sections],
  );

  const showGlobalPinnedInStatus =
    globalPinnedSidebarSection !== null &&
    !hiddenSectionIds.includes(BUILTIN_SECTION_IDS.pinned);

  const statusDedupRoomIds = useMemo(
    () =>
      showGlobalPinnedInStatus && globalPinnedSidebarSection
        ? collectGlobalPinnedStatusDedupIds(
            visibleGlobalPinnedEntries,
            globalPinnedSidebarSection.collapsed,
          )
        : EMPTY_ID_SET,
    [
      globalPinnedSidebarSection,
      showGlobalPinnedInStatus,
      visibleGlobalPinnedEntries,
    ],
  );

  const allVisibleUnpinnedIds = useMemo(() => {
    const ids: string[] = [];
    for (const section of sections) {
      if (section.kind === "pinned") continue;
      for (const room of section.rooms) {
        if (!room.pinned_at) ids.push(room.id);
      }
    }
    return ids;
  }, [sections]);

  const roomById = useMemo(
    () => new Map(shownChats.map((room) => [room.id, room])),
    [shownChats],
  );

  const handleDropOnRow = useCallback(
    ({
      position,
      section,
      sourceRoomId,
      targetRoomId,
    }: {
      position: "before" | "after";
      section: SidebarSection;
      sourceRoomId: string;
      targetRoomId: string;
    }) => {
      if (section.kind === "pinned") {
        if (!isPinnedCustomSectionKey(sourceRoomId)) {
          const sourceRoom = roomById.get(sourceRoomId);
          if (!sourceRoom) return;
          if (!sourceRoom.pinned_at && canPinOnServer) {
            onPinRoom({ pinned: true, roomId: sourceRoomId });
          }
        }
        let switched = false;
        updateOrganization((current) => {
          const result = reorderGlobalPinnedEntries(current, {
            allVisibleUnpinnedIds,
            entryKeys: globalPinnedEntryKeys,
            position,
            sourceKey: sourceRoomId,
            targetKey: targetRoomId,
          });
          switched = result.switchedToManual;
          return result.organization;
        });
        if (switched) onSwitchedToManual();
        return;
      }
      if (isPinnedCustomSectionKey(sourceRoomId)) return;
      const sourceRoom = roomById.get(sourceRoomId);
      if (!sourceRoom) return;
      if (sourceRoom.pinned_at && canPinOnServer) {
        onPinRoom({ pinned: false, roomId: sourceRoomId });
      }
      let switched = false;
      updateOrganization((current) => {
        const result = reorderRoomInSection(current, {
          allVisibleUnpinnedIds,
          customSectionId: section.customSectionId,
          position,
          sectionKind: section.kind,
          sectionRoomIds: section.rooms.map((item) => item.id),
          sourceRoomId,
          targetRoomId,
        });
        switched = result.switchedToManual;
        return result.organization;
      });
      if (switched) onSwitchedToManual();
    },
    [
      allVisibleUnpinnedIds,
      canPinOnServer,
      globalPinnedEntryKeys,
      onPinRoom,
      onSwitchedToManual,
      roomById,
      updateOrganization,
    ],
  );

  const handleDropOnSection = useCallback(
    ({
      section,
      sourceRoomId,
    }: {
      section: SidebarSection;
      sourceRoomId: string;
    }) => {
      if (isPinnedCustomSectionKey(sourceRoomId)) return;
      const sourceRoom = roomById.get(sourceRoomId);
      if (!sourceRoom) return;
      if (section.kind === "custom" && section.customSectionId) {
        if (sourceRoom.pinned_at && canPinOnServer) {
          onPinRoom({ pinned: false, roomId: sourceRoomId });
        }
        updateOrganization((current) =>
          assignRoomToCustomSection(
            current,
            sourceRoomId,
            section.customSectionId!,
          ),
        );
        return;
      }
      if (section.kind === "pinned") {
        if (!sourceRoom.pinned_at && canPinOnServer) {
          onPinRoom({ pinned: true, roomId: sourceRoomId });
        }
        return;
      }
      if (
        section.kind === "groups" ||
        section.kind === "agents" ||
        section.kind === "all"
      ) {
        if (sourceRoom.pinned_at && canPinOnServer) {
          onPinRoom({ pinned: false, roomId: sourceRoomId });
        }
        updateOrganization((current) =>
          assignRoomToCustomSection(current, sourceRoomId, null),
        );
      }
    },
    [canPinOnServer, onPinRoom, roomById, updateOrganization],
  );

  const handleDropCustomSection = useCallback(
    (params: {
      position: "before" | "after";
      sourceSectionId: string;
      targetSectionId: string;
    }) => {
      updateOrganization((current) => reorderCustomSections(current, params));
    },
    [updateOrganization],
  );

  const dragDrop = useSidebarDragDrop({
    onDropCustomSection: handleDropCustomSection,
    onDropOnRow: handleDropOnRow,
    onDropOnSection: handleDropOnSection,
  });

  const shiftCustomSectionOrder = useCallback(
    (
      sectionId: string,
      direction: "up" | "down",
      visibleCustomSectionIds: readonly string[],
    ) => {
      updateOrganization((current) =>
        shiftCustomSection(current, {
          direction,
          sectionId,
          visibleCustomSectionIds,
        }),
      );
    },
    [updateOrganization],
  );

  const getSectionDragBinding = useCallback(
    (section: SidebarSection, visibleCustomSectionIds: readonly string[]) => {
      const customId = section.customSectionId;
      const customIndex = customId
        ? visibleCustomSectionIds.indexOf(customId)
        : -1;
      const reorderable =
        section.kind === "custom" &&
        Boolean(customId) &&
        visibleCustomSectionIds.length > 1 &&
        customIndex !== -1;
      const dropIndicator =
        reorderable &&
        dragDrop.dropTarget?.kind === "custom-section" &&
        dragDrop.dropTarget.sectionId === section.id
          ? dragDrop.dropTarget.position
          : null;
      const sectionDropActive =
        dragDrop.dropTarget?.kind === "section" &&
        dragDrop.dropTarget.sectionId === section.id;

      const bodyDragProps = reorderable
        ? {
            onDragOver: (event: DragEvent<HTMLDivElement>) => {
              dragDrop.handleCustomSectionDragOver(event, section, "after");
            },
            onDrop: (event: DragEvent<HTMLDivElement>) => {
              dragDrop.handleCustomSectionDrop(event, section, "after");
            },
          }
        : undefined;

      const emptyDropProps = {
        onDragLeave: (event: DragEvent<HTMLDivElement>) =>
          dragDrop.handleSectionDragLeave(event, section.id),
        onDragOver: (event: DragEvent<HTMLDivElement>) => {
          if (
            reorderable &&
            dragDrop.handleCustomSectionDragOver(event, section, "after")
          ) {
            return;
          }
          dragDrop.handleSectionDragOver(event, section);
        },
        onDrop: (event: DragEvent<HTMLDivElement>) => {
          if (
            reorderable &&
            dragDrop.handleCustomSectionDrop(event, section, "after")
          ) {
            return;
          }
          dragDrop.handleSectionDrop(event, section);
        },
      };

      const headerProps = {
        canMoveDown:
          reorderable && customIndex < visibleCustomSectionIds.length - 1,
        canMoveUp: reorderable && customIndex > 0,
        draggable: reorderable,
        dropActive: sectionDropActive,
        onDragEnd: reorderable ? dragDrop.handleDragEnd : undefined,
        onDragLeave: (event: DragEvent<HTMLDivElement>) =>
          dragDrop.handleSectionDragLeave(event, section.id),
        onDragOver: (event: DragEvent<HTMLDivElement>) => {
          if (
            reorderable &&
            dragDrop.handleCustomSectionDragOver(event, section)
          ) {
            return;
          }
          dragDrop.handleSectionDragOver(event, section);
        },
        onDragStart:
          reorderable && customId
            ? (event: DragEvent<HTMLDivElement>) =>
                dragDrop.handleCustomSectionDragStart(event, customId)
            : undefined,
        onDrop: (event: DragEvent<HTMLDivElement>) => {
          if (reorderable && dragDrop.handleCustomSectionDrop(event, section)) {
            return;
          }
          dragDrop.handleSectionDrop(event, section);
        },
        onMoveDown:
          reorderable && customId
            ? () =>
                shiftCustomSectionOrder(
                  customId,
                  "down",
                  visibleCustomSectionIds,
                )
            : undefined,
        onMoveUp:
          reorderable && customId
            ? () =>
                shiftCustomSectionOrder(customId, "up", visibleCustomSectionIds)
            : undefined,
      };

      return {
        bodyDragProps,
        dropIndicator,
        emptyDropProps,
        headerProps,
        isDragging:
          reorderable && dragDrop.draggingCustomSectionId === customId,
        sectionDropActive,
        wrapperOnDragLeave: reorderable
          ? (event: DragEvent<HTMLDivElement>) =>
              dragDrop.handleCustomSectionDragLeave(event, section.id)
          : undefined,
      };
    },
    [dragDrop, shiftCustomSectionOrder],
  );

  const shiftRow = useCallback(
    (params: {
      readonly direction: "up" | "down";
      readonly roomId: string;
      readonly section: SidebarSection;
      readonly sectionRoomIds: readonly string[];
    }) => {
      let switched = false;
      updateOrganization((current) => {
        if (params.section.kind === "pinned") {
          const idx = globalPinnedEntryKeys.indexOf(params.roomId);
          const targetKey =
            idx === -1
              ? undefined
              : globalPinnedEntryKeys[
                  params.direction === "up" ? idx - 1 : idx + 1
                ];
          if (!targetKey) return current;
          const result = reorderGlobalPinnedEntries(current, {
            allVisibleUnpinnedIds,
            entryKeys: globalPinnedEntryKeys,
            position: params.direction === "up" ? "before" : "after",
            sourceKey: params.roomId,
            targetKey,
          });
          switched = result.switchedToManual;
          return result.organization;
        }
        const result = shiftRoomInSection(current, {
          allVisibleUnpinnedIds,
          customSectionId: params.section.customSectionId,
          direction: params.direction,
          roomId: params.roomId,
          sectionKind: params.section.kind,
          sectionRoomIds: params.sectionRoomIds,
        });
        switched = result.switchedToManual;
        return result.organization;
      });
      if (switched) onSwitchedToManual();
    },
    [
      allVisibleUnpinnedIds,
      globalPinnedEntryKeys,
      onSwitchedToManual,
      updateOrganization,
    ],
  );

  return {
    allVisibleUnpinnedIds,
    closeCustomSectionMenu,
    dragDrop,
    effectiveSections,
    getSectionDragBinding,
    globalPinnedEntries,
    globalPinnedEntryKeys,
    globalPinnedRoomIds,
    globalPinnedSidebarSection,
    handleCustomSectionContextMenu,
    handleToggleCustomSectionPin,
    openCustomSectionMenu,
    roomById,
    shiftCustomSectionOrder,
    shiftRow,
    showGlobalPinnedInStatus,
    statusDedupRoomIds,
    visibleGlobalPinnedEntries,
  };
}
