import { type DragEvent, useCallback, useRef, useState } from "react";

import { isPinnedCustomSectionKey } from "./global-pinned-lingerx";
import type { SidebarSection } from "./sidebar-organization";

const ROOM_DRAG_MIME = "application/x-linger-room-id";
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

function transferHasType(
  transfer: DataTransfer | null | undefined,
  mime: string,
): boolean {
  if (!transfer) return false;
  if (
    transfer.types &&
    typeof transfer.types.includes === "function" &&
    transfer.types.includes(mime)
  ) {
    return true;
  }
  return (
    typeof transfer.getData === "function" &&
    transfer.getData(mime).trim().length > 0
  );
}

function resolvePointerDropPosition(
  event: DragEvent<HTMLElement>,
  forcedPosition?: "before" | "after",
): "before" | "after" {
  if (forcedPosition) return forcedPosition;
  const rect = event.currentTarget.getBoundingClientRect();
  return rect.height > 0 && event.clientY > rect.top + rect.height / 2
    ? "after"
    : "before";
}

export function useSidebarDragDrop({
  onDropCustomSection,
  onDropOnRow,
  onDropOnSection,
}: {
  onDropCustomSection?: (params: {
    position: "before" | "after";
    sourceSectionId: string;
    targetSectionId: string;
  }) => void;
  onDropOnRow: (params: {
    position: "before" | "after";
    section: SidebarSection;
    sourceRoomId: string;
    targetRoomId: string;
  }) => void;
  onDropOnSection: (params: {
    section: SidebarSection;
    sourceRoomId: string;
  }) => void;
}): SidebarDragDropController {
  const [draggingRoomId, setDraggingRoomId] = useState<string | null>(null);
  const [draggingCustomSectionId, setDraggingCustomSectionId] = useState<
    string | null
  >(null);
  const [dropTarget, setDropTarget] = useState<SidebarDropTarget | null>(null);
  const draggingRoomRef = useRef<string | null>(null);
  const draggingCustomSectionRef = useRef<string | null>(null);
  const dropTargetRef = useRef<SidebarDropTarget | null>(null);

  const clearDrag = useCallback(() => {
    draggingRoomRef.current = null;
    draggingCustomSectionRef.current = null;
    dropTargetRef.current = null;
    setDraggingRoomId(null);
    setDraggingCustomSectionId(null);
    setDropTarget(null);
  }, []);

  const resolveDraggedCustomSectionId = useCallback(
    (event: DragEvent<HTMLElement>): string | null => {
      if (draggingRoomRef.current) return null;
      if (draggingCustomSectionRef.current) {
        return draggingCustomSectionRef.current;
      }
      const transfer = event.dataTransfer;
      if (!transfer || typeof transfer.getData !== "function") return null;
      const customSectionId = transfer.getData(CUSTOM_SECTION_DRAG_MIME).trim();
      return customSectionId || null;
    },
    [],
  );

  const resolveDraggedRoomId = useCallback(
    (event: DragEvent<HTMLElement>): string | null => {
      if (draggingCustomSectionRef.current) return null;
      if (draggingRoomRef.current) return draggingRoomRef.current;
      const transfer = event.dataTransfer;
      if (!transfer || typeof transfer.getData !== "function") return null;
      if (transferHasType(transfer, CUSTOM_SECTION_DRAG_MIME)) return null;
      const roomId =
        transfer.getData(ROOM_DRAG_MIME) || transfer.getData("text/plain");
      return roomId ? roomId.trim() : null;
    },
    [],
  );

  const updateDropTarget = useCallback((next: SidebarDropTarget | null) => {
    const current = dropTargetRef.current;
    if (
      current?.kind === next?.kind &&
      current?.sectionId === next?.sectionId &&
      (current?.kind !== "row" ||
        next?.kind !== "row" ||
        (current.roomId === next.roomId &&
          current.position === next.position)) &&
      (current?.kind !== "custom-section" ||
        next?.kind !== "custom-section" ||
        (current.customSectionId === next.customSectionId &&
          current.position === next.position))
    ) {
      return;
    }
    dropTargetRef.current = next;
    setDropTarget(next);
  }, []);

  const handleRowDragStart = useCallback(
    (event: DragEvent<HTMLElement>, roomId: string) => {
      draggingCustomSectionRef.current = null;
      setDraggingCustomSectionId(null);
      draggingRoomRef.current = roomId;
      setDraggingRoomId(roomId);
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        if (typeof event.dataTransfer.setData === "function") {
          event.dataTransfer.setData(ROOM_DRAG_MIME, roomId);
          event.dataTransfer.setData("text/plain", roomId);
        }
      }
    },
    [],
  );

  const handleCustomSectionDragStart = useCallback(
    (event: DragEvent<HTMLElement>, customSectionId: string) => {
      draggingRoomRef.current = null;
      setDraggingRoomId(null);
      draggingCustomSectionRef.current = customSectionId;
      setDraggingCustomSectionId(customSectionId);
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        if (typeof event.dataTransfer.setData === "function") {
          event.dataTransfer.setData(CUSTOM_SECTION_DRAG_MIME, customSectionId);
        }
      }
    },
    [],
  );

  const handleCustomSectionDragOver = useCallback(
    (
      event: DragEvent<HTMLElement>,
      section: SidebarSection,
      forcedPosition?: "before" | "after",
    ): boolean => {
      const sourceSectionId = resolveDraggedCustomSectionId(event);
      if (!sourceSectionId) return false;
      if (section.kind !== "custom" || !section.customSectionId) return true;
      if (sourceSectionId === section.customSectionId) {
        if (dropTargetRef.current?.kind === "custom-section") {
          updateDropTarget(null);
        }
        return true;
      }
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
      }
      updateDropTarget({
        customSectionId: section.customSectionId,
        kind: "custom-section",
        position: resolvePointerDropPosition(event, forcedPosition),
        sectionId: section.id,
      });
      return true;
    },
    [resolveDraggedCustomSectionId, updateDropTarget],
  );

  const clearDropTargetOnLeave = useCallback(
    (
      event: DragEvent<HTMLElement>,
      kind: "custom-section" | "section",
      sectionId: string,
    ) => {
      const related = event.relatedTarget;
      if (related instanceof Node && event.currentTarget.contains(related)) {
        return;
      }
      if (
        dropTargetRef.current?.kind === kind &&
        dropTargetRef.current.sectionId === sectionId
      ) {
        updateDropTarget(null);
      }
    },
    [updateDropTarget],
  );

  const handleCustomSectionDragLeave = useCallback(
    (event: DragEvent<HTMLElement>, sectionId: string) => {
      clearDropTargetOnLeave(event, "custom-section", sectionId);
    },
    [clearDropTargetOnLeave],
  );

  const handleCustomSectionDrop = useCallback(
    (
      event: DragEvent<HTMLElement>,
      section: SidebarSection,
      forcedPosition?: "before" | "after",
    ): boolean => {
      const sourceSectionId = resolveDraggedCustomSectionId(event);
      if (!sourceSectionId) return false;
      if (section.kind !== "custom" || !section.customSectionId) {
        clearDrag();
        return true;
      }
      event.preventDefault();
      event.stopPropagation();
      const currentTarget = dropTargetRef.current;
      const position =
        currentTarget?.kind === "custom-section" &&
        currentTarget.sectionId === section.id
          ? currentTarget.position
          : resolvePointerDropPosition(event, forcedPosition);
      clearDrag();
      if (sourceSectionId === section.customSectionId) return true;
      onDropCustomSection?.({
        position,
        sourceSectionId,
        targetSectionId: section.customSectionId,
      });
      return true;
    },
    [clearDrag, onDropCustomSection, resolveDraggedCustomSectionId],
  );

  const handleRowDragOver = useCallback(
    (
      event: DragEvent<HTMLElement>,
      section: SidebarSection,
      targetRoomId: string,
    ) => {
      const sourceRoomId = resolveDraggedRoomId(event);
      if (!sourceRoomId || sourceRoomId === targetRoomId) return;
      if (isPinnedCustomSectionKey(sourceRoomId) && section.kind !== "pinned") {
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
      }
      updateDropTarget({
        kind: "row",
        position: resolvePointerDropPosition(event),
        roomId: targetRoomId,
        sectionId: section.id,
      });
    },
    [resolveDraggedRoomId, updateDropTarget],
  );

  const handleRowDrop = useCallback(
    (
      event: DragEvent<HTMLElement>,
      section: SidebarSection,
      targetRoomId: string,
    ) => {
      const sourceRoomId = resolveDraggedRoomId(event);
      if (!sourceRoomId) {
        if (!draggingCustomSectionRef.current) clearDrag();
        return;
      }
      if (isPinnedCustomSectionKey(sourceRoomId) && section.kind !== "pinned") {
        clearDrag();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const currentTarget = dropTargetRef.current;
      const position =
        currentTarget?.kind === "row" &&
        currentTarget.roomId === targetRoomId &&
        currentTarget.sectionId === section.id
          ? currentTarget.position
          : resolvePointerDropPosition(event);
      clearDrag();
      if (sourceRoomId === targetRoomId) return;
      onDropOnRow({ position, section, sourceRoomId, targetRoomId });
    },
    [clearDrag, onDropOnRow, resolveDraggedRoomId],
  );

  const handleSectionDragOver = useCallback(
    (event: DragEvent<HTMLElement>, section: SidebarSection) => {
      const sourceRoomId = resolveDraggedRoomId(event);
      if (
        !sourceRoomId ||
        section.kind === "running" ||
        isPinnedCustomSectionKey(sourceRoomId)
      ) {
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
      }
      updateDropTarget({ kind: "section", sectionId: section.id });
    },
    [resolveDraggedRoomId, updateDropTarget],
  );

  const handleSectionDragLeave = useCallback(
    (event: DragEvent<HTMLElement>, sectionId: string) => {
      clearDropTargetOnLeave(event, "section", sectionId);
    },
    [clearDropTargetOnLeave],
  );

  const handleSectionDrop = useCallback(
    (event: DragEvent<HTMLElement>, section: SidebarSection) => {
      const sourceRoomId = resolveDraggedRoomId(event);
      if (
        !sourceRoomId ||
        section.kind === "running" ||
        isPinnedCustomSectionKey(sourceRoomId)
      ) {
        if (!draggingCustomSectionRef.current) clearDrag();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      clearDrag();
      onDropOnSection({ section, sourceRoomId });
    },
    [clearDrag, onDropOnSection, resolveDraggedRoomId],
  );

  return {
    draggingCustomSectionId,
    draggingRoomId,
    dropTarget,
    handleCustomSectionDragLeave,
    handleCustomSectionDragOver,
    handleCustomSectionDragStart,
    handleCustomSectionDrop,
    handleDragEnd: clearDrag,
    handleRowDragOver,
    handleRowDragStart,
    handleRowDrop,
    handleSectionDragLeave,
    handleSectionDragOver,
    handleSectionDrop,
  };
}
