import {
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useSyncExternalStore,
} from "react";

import {
  getRoomComposerEditorHeightSnapshot,
  setComposerActiveDragHeight,
  subscribeRoomComposerEditorHeight,
} from "../composer-viewport-budget";
import {
  MIN_COMPOSER_RESIZE_HEIGHT,
  writeComposerCustomHeight,
} from "./chat-ux-preferences";

const KEYBOARD_STEP_PX = 24;
const DRAG_COMMIT_THRESHOLD_PX = 3;

export interface ComposerResizeDragState {
  readonly customHeight: number | null;
  readonly handleProps: {
    readonly "aria-orientation": "horizontal";
    readonly "aria-valuemax": number;
    readonly "aria-valuemin": number;
    readonly "aria-valuenow": number;
    readonly "data-custom-height"?: "true";
    readonly "data-dragging"?: "true";
    readonly "data-testid": "composer-resize-handle";
    readonly onDoubleClick: () => void;
    readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
    readonly onLostPointerCapture: (
      event: PointerEvent<HTMLDivElement>,
    ) => void;
    readonly onPointerCancel: (event: PointerEvent<HTMLDivElement>) => void;
    readonly onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
    readonly onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
    readonly onPointerUp: (event: PointerEvent<HTMLDivElement>) => void;
    readonly role: "separator";
    readonly tabIndex: 0;
  };
  readonly isDragging: boolean;
}

/**
 * Pointer/keyboard drag handling for the top-edge resize handle.
 * Lives in the lazy handle chunk; committed/transient height state stays
 * owned by `useComposerResizeViewport` in the parent through callbacks,
 * while live rendered auto height is synchronized from `useComposerTextarea`
 * so ARIA, keyboard stepping, and mouse drag share one exact range.
 */
export function useComposerResizeDrag({
  canResize,
  customHeight,
  dragHeight,
  isDragging,
  maxHeight,
  onDragHeightChange,
  onDraggingChange,
  onSyncHighlightScroll,
  resetHeight,
  textareaRef,
}: {
  readonly canResize: boolean;
  readonly customHeight: number | null;
  readonly dragHeight: number | null;
  readonly isDragging: boolean;
  readonly maxHeight: number;
  readonly onDragHeightChange: (height: number | null) => void;
  readonly onDraggingChange: (dragging: boolean) => void;
  readonly onSyncHighlightScroll?: () => void;
  readonly resetHeight: () => void;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
}): ComposerResizeDragState {
  const getLiveEditorSnapshot = useCallback(
    () => getRoomComposerEditorHeightSnapshot(textareaRef.current),
    [textareaRef],
  );
  const liveEditorHeight = useSyncExternalStore(
    subscribeRoomComposerEditorHeight,
    getLiveEditorSnapshot,
    () => null,
  );
  const dragSessionRef = useRef<{
    handleElement: HTMLDivElement | null;
    id: number;
    latestHeight: number;
    moved: boolean;
    pointerId: number;
    startHeight: number;
    startY: number;
  } | null>(null);
  const dragSessionIdRef = useRef(0);

  const releaseActiveDragResources = useCallback(() => {
    const session = dragSessionRef.current;
    dragSessionRef.current = null;
    if (session?.handleElement) {
      try {
        if (session.handleElement.hasPointerCapture?.(session.pointerId)) {
          session.handleElement.releasePointerCapture(session.pointerId);
        }
      } catch {
        // Ignore browsers or test environments without active pointer capture.
      }
    }
    const textarea = textareaRef.current;
    if (textarea) {
      textarea.style.transition = "";
      setComposerActiveDragHeight(textarea, null);
    }
  }, [textareaRef]);

  const invalidateActiveDrag = useCallback(() => {
    if (!dragSessionRef.current) return;
    dragSessionIdRef.current += 1;
    releaseActiveDragResources();
    onDragHeightChange(null);
    onDraggingChange(false);
  }, [onDragHeightChange, onDraggingChange, releaseActiveDragResources]);

  useEffect(() => {
    if (!isDragging) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      invalidateActiveDrag();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [invalidateActiveDrag, isDragging]);

  useEffect(() => {
    if (!canResize) {
      invalidateActiveDrag();
    }
  }, [canResize, invalidateActiveDrag]);

  useEffect(() => {
    return () => {
      releaseActiveDragResources();
    };
  }, [releaseActiveDragResources]);

  const effectiveMinHeight = Math.min(MIN_COMPOSER_RESIZE_HEIGHT, maxHeight);
  const clampHeight = useCallback(
    (height: number) => {
      const rounded = Math.round(height);
      if (!Number.isFinite(rounded)) return effectiveMinHeight;
      return Math.max(effectiveMinHeight, Math.min(maxHeight, rounded));
    },
    [effectiveMinHeight, maxHeight],
  );

  const activeDragging = canResize && isDragging;
  const effectiveCustomHeight =
    dragHeight !== null
      ? clampHeight(dragHeight)
      : customHeight !== null
        ? clampHeight(customHeight)
        : null;
  // In automatic mode, include the real rendered editor height (e.g. empty 40px
  // or auto-grown 400px) inside the reported ARIA range so assistive tech and
  // keyboard/pointer stepping always start from the true rendered height.
  const ariaMinHeight =
    effectiveCustomHeight === null && liveEditorHeight !== null
      ? Math.min(effectiveMinHeight, liveEditorHeight)
      : effectiveMinHeight;
  const ariaMaxHeight =
    effectiveCustomHeight === null && liveEditorHeight !== null
      ? Math.max(maxHeight, liveEditorHeight)
      : maxHeight;
  const currentAriaHeight =
    effectiveCustomHeight ??
    (liveEditorHeight !== null ? liveEditorHeight : effectiveMinHeight);

  const finishDrag = useCallback(
    (event: PointerEvent<HTMLDivElement>, commit: boolean) => {
      const session = dragSessionRef.current;
      if (
        !session ||
        session.pointerId !== event.pointerId ||
        session.id !== dragSessionIdRef.current
      ) {
        return;
      }
      dragSessionRef.current = null;
      try {
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore browsers or test environments without active pointer capture.
      }
      const textarea = textareaRef.current;
      if (textarea) {
        textarea.style.transition = "";
        setComposerActiveDragHeight(textarea, null);
      }
      onDragHeightChange(null);
      onDraggingChange(false);
      if (commit && session.moved) {
        writeComposerCustomHeight(clampHeight(session.latestHeight));
      }
    },
    [clampHeight, onDragHeightChange, onDraggingChange, textareaRef],
  );

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (!canResize || event.pointerType === "touch") return;
      if (event.pointerType !== "pen" && event.button !== 0) return;
      const textarea = textareaRef.current;
      if (!textarea) return;
      event.preventDefault();
      const measured =
        textarea.getBoundingClientRect().height ||
        Number.parseFloat(textarea.style.height) ||
        liveEditorHeight ||
        effectiveMinHeight;
      const startHeight =
        effectiveCustomHeight !== null
          ? clampHeight(measured)
          : Math.round(measured);
      dragSessionIdRef.current += 1;
      dragSessionRef.current = {
        handleElement: event.currentTarget,
        id: dragSessionIdRef.current,
        latestHeight: startHeight,
        moved: false,
        pointerId: event.pointerId,
        startHeight,
        startY: event.clientY,
      };
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        // Ignore environments without Pointer Capture support.
      }
      textarea.style.transition = "none";
      onDraggingChange(true);
    },
    [
      canResize,
      clampHeight,
      effectiveCustomHeight,
      effectiveMinHeight,
      liveEditorHeight,
      onDraggingChange,
      textareaRef,
    ],
  );

  const onPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const session = dragSessionRef.current;
      if (
        !session ||
        session.pointerId !== event.pointerId ||
        session.id !== dragSessionIdRef.current
      ) {
        return;
      }
      const deltaY = session.startY - event.clientY;
      if (!session.moved && Math.abs(deltaY) < DRAG_COMMIT_THRESHOLD_PX) {
        return;
      }
      const rawTarget = session.startHeight + deltaY;
      if (
        effectiveCustomHeight === null &&
        session.startHeight > maxHeight &&
        rawTarget >= maxHeight
      ) {
        // Dragging upward (or still above the custom ceiling) from an
        // auto-grown editor must not snap it downward to `maxHeight`.
        return;
      }
      if (
        effectiveCustomHeight === null &&
        session.startHeight < effectiveMinHeight &&
        rawTarget <= session.startHeight
      ) {
        // Dragging downward from an empty auto editor (e.g. 40px) must not
        // jump it upward to `effectiveMinHeight` (72px).
        return;
      }
      session.moved = true;
      const nextHeight = clampHeight(rawTarget);
      session.latestHeight = nextHeight;
      setComposerActiveDragHeight(textareaRef.current, nextHeight);
      onDragHeightChange(nextHeight);
      onSyncHighlightScroll?.();
    },
    [
      clampHeight,
      effectiveCustomHeight,
      effectiveMinHeight,
      maxHeight,
      onDragHeightChange,
      onSyncHighlightScroll,
      textareaRef,
    ],
  );

  const onPointerUp = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      finishDrag(event, true);
    },
    [finishDrag],
  );

  const onPointerCancel = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      finishDrag(event, false);
    },
    [finishDrag],
  );

  const onLostPointerCapture = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      finishDrag(event, true);
    },
    [finishDrag],
  );

  const onDoubleClick = useCallback(() => {
    invalidateActiveDrag();
    resetHeight();
  }, [invalidateActiveDrag, resetHeight]);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (!canResize) return;
      const textarea = textareaRef.current;
      const measuredAuto =
        textarea?.getBoundingClientRect().height ||
        liveEditorHeight ||
        effectiveMinHeight;
      const current =
        effectiveCustomHeight !== null
          ? effectiveCustomHeight
          : Math.round(measuredAuto);
      if (event.key === "ArrowUp") {
        event.preventDefault();
        // Never shrink an auto-grown editor whose rendered height already
        // meets or exceeds the resize ceiling.
        if (effectiveCustomHeight === null && current >= maxHeight) {
          return;
        }
        writeComposerCustomHeight(clampHeight(current + KEYBOARD_STEP_PX));
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        // Never jump an empty auto editor (e.g. 40px) upward to minHeight (72px)
        // when the user explicitly requests shrinking.
        if (effectiveCustomHeight === null && current <= effectiveMinHeight) {
          return;
        }
        writeComposerCustomHeight(clampHeight(current - KEYBOARD_STEP_PX));
      } else if (
        event.key === "Home" ||
        event.key === "Enter" ||
        event.key === "Backspace" ||
        event.key === "Delete" ||
        event.key === "0"
      ) {
        event.preventDefault();
        resetHeight();
      }
    },
    [
      canResize,
      clampHeight,
      effectiveCustomHeight,
      effectiveMinHeight,
      liveEditorHeight,
      maxHeight,
      resetHeight,
      textareaRef,
    ],
  );

  return {
    customHeight: effectiveCustomHeight,
    handleProps: {
      "aria-orientation": "horizontal",
      "aria-valuemax": ariaMaxHeight,
      "aria-valuemin": ariaMinHeight,
      "aria-valuenow": currentAriaHeight,
      ...(effectiveCustomHeight !== null
        ? { "data-custom-height": "true" as const }
        : {}),
      ...(activeDragging ? { "data-dragging": "true" as const } : {}),
      "data-testid": "composer-resize-handle",
      onDoubleClick,
      onKeyDown,
      onLostPointerCapture,
      onPointerCancel,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      role: "separator",
      tabIndex: 0,
    },
    isDragging: activeDragging,
  };
}
