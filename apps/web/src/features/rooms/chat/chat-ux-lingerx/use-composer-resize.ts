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
  MIN_COMPOSER_RESIZE_HEIGHT,
  useComposerCustomHeight,
  writeComposerCustomHeight,
} from "./chat-ux-preferences";

const KEYBOARD_STEP_PX = 24;
const DRAG_COMMIT_THRESHOLD_PX = 3;
const NARROW_VIEWPORT_MAX_WIDTH_PX = 767;

function isTouchOrNarrowViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") {
    if (
      window.matchMedia("(pointer: coarse)").matches ||
      window.matchMedia(`(max-width: ${NARROW_VIEWPORT_MAX_WIDTH_PX}px)`)
        .matches
    ) {
      return true;
    }
  }
  if (
    typeof window.innerWidth === "number" &&
    window.innerWidth > 0 &&
    window.innerWidth <= NARROW_VIEWPORT_MAX_WIDTH_PX
  ) {
    return true;
  }
  return false;
}

export interface UseComposerResizeInput {
  readonly enabled: boolean;
  readonly onSyncHighlightScroll?: () => void;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
}

export interface ComposerResizeState {
  /** False on touch/coarse-pointer or narrow mobile viewports so no drag intercept zone mounts. */
  readonly canResize: boolean;
  readonly customHeight: number | null;
  readonly isDragging: boolean;
  readonly maxHeight: number;
  readonly minHeight: number;
  readonly resetHeight: () => void;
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
}

/**
 * Manages pointer drag (with `lostpointercapture` cleanup), keyboard stepping,
 * double-click reset, and browser persistence for the chat composer's top-edge
 * height handle. Automatically disables itself on touch / narrow viewports.
 */
export function useComposerResize({
  enabled,
  onSyncHighlightScroll,
  textareaRef,
}: UseComposerResizeInput): ComposerResizeState {
  const storedHeight = useComposerCustomHeight();
  const [touchOrNarrow, setTouchOrNarrow] = useState(isTouchOrNarrowViewport);
  const [viewportMaxHeight, setViewportMaxHeight] = useState(() =>
    computeMaxComposerHeight(),
  );
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const canResize = enabled && !touchOrNarrow;
  const [prevCanResize, setPrevCanResize] = useState(canResize);
  if (canResize !== prevCanResize) {
    setPrevCanResize(canResize);
    if (!canResize) {
      setIsDragging(false);
      setDragHeight(null);
    }
  }

  const dragSessionRef = useRef<{
    handleElement: HTMLDivElement | null;
    latestHeight: number;
    moved: boolean;
    pointerId: number;
    startHeight: number;
    startY: number;
  } | null>(null);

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

  const abortActiveDrag = useCallback(() => {
    releaseActiveDragResources();
    setIsDragging(false);
    setDragHeight(null);
  }, [releaseActiveDragResources]);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const syncViewport = () => {
      const nextTouchOrNarrow = isTouchOrNarrowViewport();
      setTouchOrNarrow(nextTouchOrNarrow);
      setViewportMaxHeight(computeMaxComposerHeight());
      if (nextTouchOrNarrow && dragSessionRef.current) {
        abortActiveDrag();
      }
    };
    syncViewport();
    window.addEventListener("resize", syncViewport);
    const coarseQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(pointer: coarse)")
        : null;
    const narrowQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia(`(max-width: ${NARROW_VIEWPORT_MAX_WIDTH_PX}px)`)
        : null;
    coarseQuery?.addEventListener?.("change", syncViewport);
    narrowQuery?.addEventListener?.("change", syncViewport);
    return () => {
      window.removeEventListener("resize", syncViewport);
      coarseQuery?.removeEventListener?.("change", syncViewport);
      narrowQuery?.removeEventListener?.("change", syncViewport);
    };
  }, [abortActiveDrag, enabled]);

  useEffect(() => {
    if (!canResize) {
      releaseActiveDragResources();
    }
    return () => {
      releaseActiveDragResources();
    };
  }, [canResize, releaseActiveDragResources]);

  const activeDragging = canResize && isDragging;
  const effectiveCustomHeight = !canResize
    ? null
    : dragHeight !== null
      ? clampComposerCustomHeight(dragHeight)
      : storedHeight !== null
        ? clampComposerCustomHeight(storedHeight)
        : null;

  const resetHeight = useCallback(() => {
    dragSessionRef.current = null;
    setIsDragging(false);
    setDragHeight(null);
    const textarea = textareaRef.current;
    if (textarea) {
      textarea.style.transition = "";
    }
    writeComposerCustomHeight(null);
  }, [textareaRef]);

  const finishDrag = useCallback(
    (event: PointerEvent<HTMLDivElement>, commit: boolean) => {
      const session = dragSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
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
      setIsDragging(false);
      setDragHeight(null);
      if (commit && session.moved) {
        writeComposerCustomHeight(
          clampComposerCustomHeight(session.latestHeight),
        );
      }
    },
    [textareaRef],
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
      dragSessionRef.current = {
        handleElement: event.currentTarget,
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
      setIsDragging(true);
    },
    [canResize, textareaRef],
  );

  const onPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const session = dragSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      const deltaY = session.startY - event.clientY;
      if (!session.moved && Math.abs(deltaY) < DRAG_COMMIT_THRESHOLD_PX) {
        return;
      }
      session.moved = true;
      const nextHeight = clampComposerCustomHeight(
        session.startHeight + deltaY,
      );
      session.latestHeight = nextHeight;
      setDragHeight(nextHeight);
      const textarea = textareaRef.current;
      if (textarea) {
        textarea.style.maxHeight = `${computeMaxComposerHeight()}px`;
        textarea.style.height = `${nextHeight}px`;
        textarea.style.overflowY =
          textarea.scrollHeight > nextHeight ? "auto" : "hidden";
      }
      onSyncHighlightScroll?.();
    },
    [onSyncHighlightScroll, textareaRef],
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
    canResize,
    customHeight: effectiveCustomHeight,
    handleProps: {
      "aria-orientation": "horizontal",
      "aria-valuemax": viewportMaxHeight,
      "aria-valuemin": MIN_COMPOSER_RESIZE_HEIGHT,
      "aria-valuenow": effectiveCustomHeight ?? MIN_COMPOSER_RESIZE_HEIGHT,
      ...(effectiveCustomHeight !== null
        ? { "data-custom-height": "true" as const }
        : {}),
      ...(activeDragging ? { "data-dragging": "true" as const } : {}),
      "data-testid": "composer-resize-handle",
      onDoubleClick: resetHeight,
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
    maxHeight: viewportMaxHeight,
    minHeight: MIN_COMPOSER_RESIZE_HEIGHT,
    resetHeight,
  };
}
