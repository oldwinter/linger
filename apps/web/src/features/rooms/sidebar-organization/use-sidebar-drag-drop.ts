import { type DragEvent, useCallback, useRef, useState } from "react";

import { isPinnedCustomSectionKey } from "./global-pinned-lingerx";
import type { SidebarSection } from "./sidebar-organization";

const ROOM_DRAG_MIME = "application/x-linger-room-id";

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
    };

export interface SidebarDragDropController {
  readonly draggingRoomId: string | null;
  readonly dropTarget: SidebarDropTarget | null;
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

export function useSidebarDragDrop({
  onDropOnRow,
  onDropOnSection,
}: {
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
  const [dropTarget, setDropTarget] = useState<SidebarDropTarget | null>(null);
  const draggingRoomRef = useRef<string | null>(null);
  const dropTargetRef = useRef<SidebarDropTarget | null>(null);

  const clearDrag = useCallback(() => {
    draggingRoomRef.current = null;
    dropTargetRef.current = null;
    setDraggingRoomId(null);
    setDropTarget(null);
  }, []);

  const resolveDraggedRoomId = useCallback(
    (event: DragEvent<HTMLElement>): string | null => {
      if (draggingRoomRef.current) return draggingRoomRef.current;
      const transfer = event.dataTransfer;
      if (!transfer || typeof transfer.getData !== "function") return null;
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
        (current.roomId === next.roomId && current.position === next.position))
    ) {
      return;
    }
    dropTargetRef.current = next;
    setDropTarget(next);
  }, []);

  const handleRowDragStart = useCallback(
    (event: DragEvent<HTMLElement>, roomId: string) => {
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
      const rect = event.currentTarget.getBoundingClientRect();
      const position: "before" | "after" =
        rect.height > 0 && event.clientY > rect.top + rect.height / 2
          ? "after"
          : "before";
      updateDropTarget({
        kind: "row",
        position,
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
        clearDrag();
        return;
      }
      if (isPinnedCustomSectionKey(sourceRoomId) && section.kind !== "pinned") {
        clearDrag();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const currentTarget = dropTargetRef.current;
      let position: "before" | "after";
      if (
        currentTarget?.kind === "row" &&
        currentTarget.roomId === targetRoomId &&
        currentTarget.sectionId === section.id
      ) {
        position = currentTarget.position;
      } else {
        const rect = event.currentTarget.getBoundingClientRect();
        position =
          rect.height > 0 && event.clientY > rect.top + rect.height / 2
            ? "after"
            : "before";
      }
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
      const related = event.relatedTarget;
      if (related instanceof Node && event.currentTarget.contains(related)) {
        return;
      }
      if (
        dropTargetRef.current?.kind === "section" &&
        dropTargetRef.current.sectionId === sectionId
      ) {
        updateDropTarget(null);
      }
    },
    [updateDropTarget],
  );

  const handleSectionDrop = useCallback(
    (event: DragEvent<HTMLElement>, section: SidebarSection) => {
      const sourceRoomId = resolveDraggedRoomId(event);
      if (
        !sourceRoomId ||
        section.kind === "running" ||
        isPinnedCustomSectionKey(sourceRoomId)
      ) {
        clearDrag();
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
    draggingRoomId,
    dropTarget,
    handleDragEnd: clearDrag,
    handleRowDragOver,
    handleRowDragStart,
    handleRowDrop,
    handleSectionDragLeave,
    handleSectionDragOver,
    handleSectionDrop,
  };
}
