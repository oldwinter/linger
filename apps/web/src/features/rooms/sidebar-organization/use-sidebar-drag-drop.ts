import {
  type DragEvent,
  type MutableRefObject,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  CUSTOM_SECTION_DRAG_MIME,
  resolvePointerDropPosition,
  type SidebarDragDropController,
  type SidebarDropTarget,
} from "./custom-section-reorder";
import { isPinnedCustomSectionKey } from "./global-pinned-lingerx";
import type { SidebarSection } from "./sidebar-organization";

export {
  CUSTOM_SECTION_DRAG_MIME,
  type SidebarDragDropController,
  type SidebarDropTarget,
};

const ROOM_DRAG_MIME = "application/x-linger-room-id";

interface SharedDragRefs {
  readonly clearDrag: () => void;
  readonly clearDropTargetOnLeave: (
    event: DragEvent<HTMLElement>,
    kind: "custom-section" | "section",
    sectionId: string,
  ) => void;
  readonly draggingCustomSectionRef: MutableRefObject<string | null>;
  readonly draggingRoomRef: MutableRefObject<string | null>;
  readonly dropTargetRef: MutableRefObject<SidebarDropTarget | null>;
  readonly setDraggingCustomSectionId: (value: string | null) => void;
  readonly setDraggingRoomId: (value: string | null) => void;
  readonly updateDropTarget: (next: SidebarDropTarget | null) => void;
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

function readDraggedRoomId(
  event: DragEvent<HTMLElement>,
  shared: SharedDragRefs,
): string | null {
  if (shared.draggingCustomSectionRef.current) return null;
  if (shared.draggingRoomRef.current) return shared.draggingRoomRef.current;
  const transfer = event.dataTransfer;
  if (!transfer || typeof transfer.getData !== "function") return null;
  if (transferHasType(transfer, CUSTOM_SECTION_DRAG_MIME)) return null;
  const roomId =
    transfer.getData(ROOM_DRAG_MIME) || transfer.getData("text/plain");
  return roomId ? roomId.trim() : null;
}

function readDraggedCustomSectionId(
  event: DragEvent<HTMLElement>,
  shared: SharedDragRefs,
): string | null {
  if (shared.draggingRoomRef.current) return null;
  if (shared.draggingCustomSectionRef.current) {
    return shared.draggingCustomSectionRef.current;
  }
  const transfer = event.dataTransfer;
  if (!transfer || typeof transfer.getData !== "function") return null;
  const customSectionId = transfer.getData(CUSTOM_SECTION_DRAG_MIME).trim();
  return customSectionId || null;
}

function isSameDropTarget(
  current: SidebarDropTarget | null,
  next: SidebarDropTarget | null,
): boolean {
  return (
    current?.kind === next?.kind &&
    current?.sectionId === next?.sectionId &&
    (current?.kind !== "row" ||
      next?.kind !== "row" ||
      (current.roomId === next.roomId && current.position === next.position)) &&
    (current?.kind !== "custom-section" ||
      next?.kind !== "custom-section" ||
      (current.customSectionId === next.customSectionId &&
        current.position === next.position))
  );
}

function applyCustomSectionDragOver(
  shared: SharedDragRefs,
  event: DragEvent<HTMLElement>,
  section: SidebarSection,
  forcedPosition?: "before" | "after",
): boolean {
  const sourceSectionId = readDraggedCustomSectionId(event, shared);
  if (!sourceSectionId) return false;
  if (section.kind !== "custom" || !section.customSectionId) return true;
  if (sourceSectionId === section.customSectionId) {
    if (shared.dropTargetRef.current?.kind === "custom-section") {
      shared.updateDropTarget(null);
    }
    return true;
  }
  event.preventDefault();
  event.stopPropagation();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  shared.updateDropTarget({
    customSectionId: section.customSectionId,
    kind: "custom-section",
    position: resolvePointerDropPosition(event, forcedPosition),
    sectionId: section.id,
  });
  return true;
}

function applyCustomSectionDrop(
  shared: SharedDragRefs,
  event: DragEvent<HTMLElement>,
  section: SidebarSection,
  forcedPosition: "before" | "after" | undefined,
  onDropCustomSection?: (params: {
    position: "before" | "after";
    sourceSectionId: string;
    targetSectionId: string;
  }) => void,
): boolean {
  const sourceSectionId = readDraggedCustomSectionId(event, shared);
  if (!sourceSectionId) return false;
  if (section.kind !== "custom" || !section.customSectionId) {
    shared.clearDrag();
    return true;
  }
  event.preventDefault();
  event.stopPropagation();
  const currentTarget = shared.dropTargetRef.current;
  const position =
    currentTarget?.kind === "custom-section" &&
    currentTarget.sectionId === section.id
      ? currentTarget.position
      : resolvePointerDropPosition(event, forcedPosition);
  shared.clearDrag();
  if (sourceSectionId === section.customSectionId) return true;
  onDropCustomSection?.({
    position,
    sourceSectionId,
    targetSectionId: section.customSectionId,
  });
  return true;
}

function useCustomSectionDragHandlers(
  shared: SharedDragRefs,
  onDropCustomSection?: (params: {
    position: "before" | "after";
    sourceSectionId: string;
    targetSectionId: string;
  }) => void,
) {
  const handleCustomSectionDragStart = useCallback(
    (event: DragEvent<HTMLElement>, customSectionId: string) => {
      shared.draggingRoomRef.current = null;
      shared.setDraggingRoomId(null);
      shared.draggingCustomSectionRef.current = customSectionId;
      shared.setDraggingCustomSectionId(customSectionId);
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        if (typeof event.dataTransfer.setData === "function") {
          event.dataTransfer.setData(CUSTOM_SECTION_DRAG_MIME, customSectionId);
        }
      }
    },
    [shared],
  );
  const handleCustomSectionDragOver = useCallback(
    (
      event: DragEvent<HTMLElement>,
      section: SidebarSection,
      forcedPosition?: "before" | "after",
    ) => applyCustomSectionDragOver(shared, event, section, forcedPosition),
    [shared],
  );
  const handleCustomSectionDragLeave = useCallback(
    (event: DragEvent<HTMLElement>, sectionId: string) => {
      shared.clearDropTargetOnLeave(event, "custom-section", sectionId);
    },
    [shared],
  );
  const handleCustomSectionDrop = useCallback(
    (
      event: DragEvent<HTMLElement>,
      section: SidebarSection,
      forcedPosition?: "before" | "after",
    ) =>
      applyCustomSectionDrop(
        shared,
        event,
        section,
        forcedPosition,
        onDropCustomSection,
      ),
    [onDropCustomSection, shared],
  );
  return {
    handleCustomSectionDragLeave,
    handleCustomSectionDragOver,
    handleCustomSectionDragStart,
    handleCustomSectionDrop,
  };
}

function useRowDragHandlers(
  shared: SharedDragRefs,
  onDropOnRow: (params: {
    position: "before" | "after";
    section: SidebarSection;
    sourceRoomId: string;
    targetRoomId: string;
  }) => void,
) {
  const handleRowDragStart = useCallback(
    (event: DragEvent<HTMLElement>, roomId: string) => {
      shared.draggingCustomSectionRef.current = null;
      shared.setDraggingCustomSectionId(null);
      shared.draggingRoomRef.current = roomId;
      shared.setDraggingRoomId(roomId);
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        if (typeof event.dataTransfer.setData === "function") {
          event.dataTransfer.setData(ROOM_DRAG_MIME, roomId);
          event.dataTransfer.setData("text/plain", roomId);
        }
      }
    },
    [shared],
  );

  const handleRowDragOver = useCallback(
    (
      event: DragEvent<HTMLElement>,
      section: SidebarSection,
      targetRoomId: string,
    ) => {
      const sourceRoomId = readDraggedRoomId(event, shared);
      if (!sourceRoomId || sourceRoomId === targetRoomId) return;
      if (isPinnedCustomSectionKey(sourceRoomId) && section.kind !== "pinned") {
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      shared.updateDropTarget({
        kind: "row",
        position: resolvePointerDropPosition(event),
        roomId: targetRoomId,
        sectionId: section.id,
      });
    },
    [shared],
  );

  const handleRowDrop = useCallback(
    (
      event: DragEvent<HTMLElement>,
      section: SidebarSection,
      targetRoomId: string,
    ) => {
      const sourceRoomId = readDraggedRoomId(event, shared);
      if (!sourceRoomId) {
        if (!shared.draggingCustomSectionRef.current) shared.clearDrag();
        return;
      }
      if (isPinnedCustomSectionKey(sourceRoomId) && section.kind !== "pinned") {
        shared.clearDrag();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const currentTarget = shared.dropTargetRef.current;
      const position =
        currentTarget?.kind === "row" &&
        currentTarget.roomId === targetRoomId &&
        currentTarget.sectionId === section.id
          ? currentTarget.position
          : resolvePointerDropPosition(event);
      shared.clearDrag();
      if (sourceRoomId === targetRoomId) return;
      onDropOnRow({ position, section, sourceRoomId, targetRoomId });
    },
    [onDropOnRow, shared],
  );

  return { handleRowDragOver, handleRowDragStart, handleRowDrop };
}

function useSectionRoomDropHandlers(
  shared: SharedDragRefs,
  onDropOnSection: (params: {
    section: SidebarSection;
    sourceRoomId: string;
  }) => void,
) {
  const handleSectionDragOver = useCallback(
    (event: DragEvent<HTMLElement>, section: SidebarSection) => {
      const sourceRoomId = readDraggedRoomId(event, shared);
      if (
        !sourceRoomId ||
        section.kind === "running" ||
        isPinnedCustomSectionKey(sourceRoomId)
      ) {
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      shared.updateDropTarget({ kind: "section", sectionId: section.id });
    },
    [shared],
  );

  const handleSectionDragLeave = useCallback(
    (event: DragEvent<HTMLElement>, sectionId: string) => {
      shared.clearDropTargetOnLeave(event, "section", sectionId);
    },
    [shared],
  );

  const handleSectionDrop = useCallback(
    (event: DragEvent<HTMLElement>, section: SidebarSection) => {
      const sourceRoomId = readDraggedRoomId(event, shared);
      if (
        !sourceRoomId ||
        section.kind === "running" ||
        isPinnedCustomSectionKey(sourceRoomId)
      ) {
        if (!shared.draggingCustomSectionRef.current) shared.clearDrag();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      shared.clearDrag();
      onDropOnSection({ section, sourceRoomId });
    },
    [onDropOnSection, shared],
  );

  return { handleSectionDragLeave, handleSectionDragOver, handleSectionDrop };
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

  const updateDropTarget = useCallback((next: SidebarDropTarget | null) => {
    if (isSameDropTarget(dropTargetRef.current, next)) return;
    dropTargetRef.current = next;
    setDropTarget(next);
  }, []);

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

  const shared = useMemo<SharedDragRefs>(
    () => ({
      clearDrag,
      clearDropTargetOnLeave,
      draggingCustomSectionRef,
      draggingRoomRef,
      dropTargetRef,
      setDraggingCustomSectionId,
      setDraggingRoomId,
      updateDropTarget,
    }),
    [clearDrag, clearDropTargetOnLeave, updateDropTarget],
  );

  return {
    draggingCustomSectionId,
    draggingRoomId,
    dropTarget,
    ...useCustomSectionDragHandlers(shared, onDropCustomSection),
    handleDragEnd: clearDrag,
    ...useRowDragHandlers(shared, onDropOnRow),
    ...useSectionRoomDropHandlers(shared, onDropOnSection),
  };
}
