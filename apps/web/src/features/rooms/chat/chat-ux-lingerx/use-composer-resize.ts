import {
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import {
  clampComposerCustomHeight,
  computeMaxComposerHeight,
  isCoarseOrNarrowViewport,
  MIN_COMPOSER_RESIZE_HEIGHT,
  useComposerCustomHeight,
  writeComposerCustomHeight,
} from "./chat-ux-preferences";

const KEYBOARD_STEP_PX = 24;
const DRAG_COMMIT_THRESHOLD_PX = 3;

export interface ComposerResizeViewportState {
  /** False on touch/coarse-pointer or narrow mobile viewports so no drag intercept zone mounts. */
  readonly canResize: boolean;
  /** Effective height (transient drag height while dragging, else committed). */
  readonly customHeight: number | null;
  readonly dragHeight: number | null;
  readonly isDragging: boolean;
  readonly maxHeight: number;
  readonly minHeight: number;
  readonly onDragHeightChange: (height: number | null) => void;
  readonly onDraggingChange: (dragging: boolean) => void;
  readonly resetHeight: () => void;
}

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
 * Viewport-aware committed composer height for `useMessageComposer`.
 * Owns the transient drag height so `useComposerTextarea` always applies
 * one shared effective height: viewport shrink/narrow clamps or resets it
 * immediately, and drag cancellation rolls back through the same path.
 */
export function useComposerResizeViewport(
  enabled: boolean,
): ComposerResizeViewportState {
  const storedHeight = useComposerCustomHeight();
  const [touchOrNarrow, setTouchOrNarrow] = useState(isCoarseOrNarrowViewport);
  const [viewportMaxHeight, setViewportMaxHeight] = useState(() =>
    computeMaxComposerHeight(),
  );
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const syncViewport = () => {
      setTouchOrNarrow(isCoarseOrNarrowViewport());
      setViewportMaxHeight(computeMaxComposerHeight());
    };
    syncViewport();
    window.addEventListener("resize", syncViewport);
    const coarseQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(pointer: coarse)")
        : null;
    const narrowQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(max-width: 767px)")
        : null;
    coarseQuery?.addEventListener?.("change", syncViewport);
    narrowQuery?.addEventListener?.("change", syncViewport);
    return () => {
      window.removeEventListener("resize", syncViewport);
      coarseQuery?.removeEventListener?.("change", syncViewport);
      narrowQuery?.removeEventListener?.("change", syncViewport);
    };
  }, [enabled]);

  const canResize = enabled && !touchOrNarrow;
  const [prevCanResize, setPrevCanResize] = useState(canResize);
  if (canResize !== prevCanResize) {
    setPrevCanResize(canResize);
    if (!canResize) {
      setDragHeight(null);
      setIsDragging(false);
    }
  }

  const resetHeight = useCallback(() => {
    setDragHeight(null);
    setIsDragging(false);
    writeComposerCustomHeight(null);
  }, []);

  return {
    canResize,
    customHeight: !canResize
      ? null
      : dragHeight !== null
        ? clampComposerCustomHeight(dragHeight)
        : storedHeight !== null
          ? clampComposerCustomHeight(storedHeight)
          : null,
    dragHeight,
    isDragging,
    maxHeight: viewportMaxHeight,
    minHeight: MIN_COMPOSER_RESIZE_HEIGHT,
    onDragHeightChange: setDragHeight,
    onDraggingChange: setIsDragging,
    resetHeight,
  };
}

/**
 * Pointer/keyboard drag handling for the top-edge resize handle.
 * Lives in the lazy handle chunk; committed/transient height state stays
 * owned by `useComposerResizeViewport` in the parent through callbacks,
 * so every height application goes through `useComposerTextarea`.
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

  const activeDragging = canResize && isDragging;
  const effectiveCustomHeight =
    dragHeight !== null ? clampComposerCustomHeight(dragHeight) : customHeight;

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
      }
      onDragHeightChange(null);
      onDraggingChange(false);
      if (commit && session.moved) {
        writeComposerCustomHeight(
          clampComposerCustomHeight(session.latestHeight),
        );
      }
    },
    [onDragHeightChange, onDraggingChange, textareaRef],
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
        MIN_COMPOSER_RESIZE_HEIGHT;
      const startHeight = Math.max(
        MIN_COMPOSER_RESIZE_HEIGHT,
        Math.round(measured),
      );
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
    [canResize, onDraggingChange, textareaRef],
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
      session.moved = true;
      const nextHeight = clampComposerCustomHeight(
        session.startHeight + deltaY,
      );
      session.latestHeight = nextHeight;
      onDragHeightChange(nextHeight);
      onSyncHighlightScroll?.();
    },
    [onDragHeightChange, onSyncHighlightScroll],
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
      const current =
        effectiveCustomHeight ??
        Math.max(
          MIN_COMPOSER_RESIZE_HEIGHT,
          Math.round(
            textarea?.getBoundingClientRect().height ||
              MIN_COMPOSER_RESIZE_HEIGHT,
          ),
        );
      if (event.key === "ArrowUp") {
        event.preventDefault();
        writeComposerCustomHeight(
          clampComposerCustomHeight(current + KEYBOARD_STEP_PX),
        );
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        writeComposerCustomHeight(
          clampComposerCustomHeight(current - KEYBOARD_STEP_PX),
        );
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
    [canResize, effectiveCustomHeight, resetHeight, textareaRef],
  );

  return {
    customHeight: effectiveCustomHeight,
    handleProps: {
      "aria-orientation": "horizontal",
      "aria-valuemax": maxHeight,
      "aria-valuemin": MIN_COMPOSER_RESIZE_HEIGHT,
      "aria-valuenow": effectiveCustomHeight ?? MIN_COMPOSER_RESIZE_HEIGHT,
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
