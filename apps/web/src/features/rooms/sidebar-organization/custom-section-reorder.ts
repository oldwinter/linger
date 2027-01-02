import type { DragEvent } from "react";

import type { SidebarSection } from "./sidebar-organization";
import type { RoomSidebarOrganization } from "./sidebar-organization-storage";

export const CUSTOM_SECTION_DRAG_MIME =
  "application/x-linger-custom-section-id";

export type SidebarDropTarget =
  | {
      kind: "row";
      position: "before" | "after";
      roomId: string;
      sectionId: string;
    }
  | {
      kind: "section";
      sectionId: string;
    }
  | {
      customSectionId: string;
      kind: "custom-section";
      position: "before" | "after";
      sectionId: string;
    };

export interface SidebarDragDropController {
  readonly draggingCustomSectionId: string | null;
  readonly draggingRoomId: string | null;
  readonly dropTarget: SidebarDropTarget | null;
  readonly handleCustomSectionDragLeave: (
    event: DragEvent<HTMLElement>,
    sectionId: string,
  ) => void;
  readonly handleCustomSectionDragOver: (
    event: DragEvent<HTMLElement>,
    section: SidebarSection,
    forcedPosition?: "before" | "after",
  ) => boolean;
  readonly handleCustomSectionDragStart: (
    event: DragEvent<HTMLElement>,
    customSectionId: string,
  ) => void;
  readonly handleCustomSectionDrop: (
    event: DragEvent<HTMLElement>,
    section: SidebarSection,
    forcedPosition?: "before" | "after",
  ) => boolean;
  readonly handleDragEnd: () => void;
  readonly handleRowDragOver: (
    event: DragEvent<HTMLElement>,
    section: SidebarSection,
    targetRoomId: string,
  ) => void;
  readonly handleRowDragStart: (
    event: DragEvent<HTMLElement>,
    roomId: string,
  ) => void;
  readonly handleRowDrop: (
    event: DragEvent<HTMLElement>,
    section: SidebarSection,
    targetRoomId: string,
  ) => void;
  readonly handleSectionDragLeave: (
    event: DragEvent<HTMLElement>,
    sectionId: string,
  ) => void;
  readonly handleSectionDragOver: (
    event: DragEvent<HTMLElement>,
    section: SidebarSection,
  ) => void;
  readonly handleSectionDrop: (
    event: DragEvent<HTMLElement>,
    section: SidebarSection,
  ) => void;
}

export function resolvePointerDropPosition(
  event: DragEvent<HTMLElement>,
  forcedPosition?: "before" | "after",
): "before" | "after" {
  if (forcedPosition) return forcedPosition;
  const rect = event.currentTarget.getBoundingClientRect();
  return rect.height > 0 && event.clientY > rect.top + rect.height / 2
    ? "after"
    : "before";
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

type ShiftCustomSectionOrderFn = (
  sectionId: string,
  direction: "up" | "down",
  visibleCustomSectionIds: readonly string[],
) => void;

function buildSectionHeaderDragProps({
  customId,
  customIndex,
  dragDrop,
  reorderable,
  section,
  sectionDropActive,
  shiftCustomSectionOrder,
  visibleCustomSectionIds,
}: {
  readonly customId: string | undefined;
  readonly customIndex: number;
  readonly dragDrop: SidebarDragDropController;
  readonly reorderable: boolean;
  readonly section: SidebarSection;
  readonly sectionDropActive: boolean;
  readonly shiftCustomSectionOrder: ShiftCustomSectionOrderFn;
  readonly visibleCustomSectionIds: readonly string[];
}) {
  return {
    canMoveDown:
      reorderable && customIndex < visibleCustomSectionIds.length - 1,
    canMoveUp: reorderable && customIndex > 0,
    draggable: reorderable,
    dropActive: sectionDropActive,
    onDragEnd: reorderable ? dragDrop.handleDragEnd : undefined,
    onDragLeave: (event: DragEvent<HTMLDivElement>) =>
      dragDrop.handleSectionDragLeave(event, section.id),
    onDragOver: (event: DragEvent<HTMLDivElement>) => {
      if (reorderable && dragDrop.handleCustomSectionDragOver(event, section)) {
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
            shiftCustomSectionOrder(customId, "down", visibleCustomSectionIds)
        : undefined,
    onMoveUp:
      reorderable && customId
        ? () => shiftCustomSectionOrder(customId, "up", visibleCustomSectionIds)
        : undefined,
  };
}

/**
 * Builds the drag-and-drop and keyboard-reorder event props for one sidebar
 * section wrapper, header, empty drop zone, and room list container.
 */
export function buildSectionDragBinding({
  dragDrop,
  section,
  shiftCustomSectionOrder,
  visibleCustomSectionIds,
}: {
  readonly dragDrop: SidebarDragDropController;
  readonly section: SidebarSection;
  readonly shiftCustomSectionOrder: ShiftCustomSectionOrderFn;
  readonly visibleCustomSectionIds: readonly string[];
}) {
  const customId = section.customSectionId;
  const customIndex = customId ? visibleCustomSectionIds.indexOf(customId) : -1;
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

  return {
    bodyDragProps,
    dropIndicator,
    emptyDropProps,
    headerProps: buildSectionHeaderDragProps({
      customId,
      customIndex,
      dragDrop,
      reorderable,
      section,
      sectionDropActive,
      shiftCustomSectionOrder,
      visibleCustomSectionIds,
    }),
    isDragging: reorderable && dragDrop.draggingCustomSectionId === customId,
    sectionDropActive,
    wrapperOnDragLeave: reorderable
      ? (event: DragEvent<HTMLDivElement>) =>
          dragDrop.handleCustomSectionDragLeave(event, section.id)
      : undefined,
  };
}
