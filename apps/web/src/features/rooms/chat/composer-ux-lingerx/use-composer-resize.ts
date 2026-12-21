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
  COMPOSER_RESIZE_KEYBOARD_STEP_PX,
  COMPOSER_RESIZE_MIN_HEIGHT_PX,
  computeComposerMaxHeight,
  useComposerCustomHeight,
} from "./composer-ux-preferences";

const DRAG_ACTIVATION_THRESHOLD_PX = 2;

interface DragSession {
  readonly pointerId: number;
  readonly startHeight: number;
  readonly startY: number;
  currentHeight: number;
  moved: boolean;
}

export interface UseComposerResizeOptions {
  readonly enabled: boolean;
  readonly minHeightPx?: number;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
}

export interface ComposerResizeController {
  readonly effectiveCustomHeightPx: number | null;
  readonly isDragging: boolean;
  readonly maxHeightPx: number;
  readonly minHeightPx: number;
  readonly onDoubleClick: () => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly onLostPointerCapture: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onPointerCancel: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onPointerDown: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onPointerMove: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onPointerUp: (event: PointerEvent<HTMLDivElement>) => void;
  readonly resetHeight: () => void;
}

function readViewportHeight(): number {
  if (typeof window === "undefined") return 800;
  return window.innerHeight || 800;
}

/**
 * Manages top-edge pointer-capture dragging, viewport-resize dynamic clamping,
 * keyboard stepping, double-click reset, and persisted custom composer height.
 */
export function useComposerResize({
  enabled,
  minHeightPx = COMPOSER_RESIZE_MIN_HEIGHT_PX,
  textareaRef,
}: UseComposerResizeOptions): ComposerResizeController {
  const [storedHeightPx, setStoredHeightPx] = useComposerCustomHeight();
  const [viewportHeight, setViewportHeight] =
    useState<number>(readViewportHeight);
  const [dragHeightPx, setDragHeightPx] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const dragSessionRef = useRef<DragSession | null>(null);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const handleResize = () => {
      setViewportHeight(readViewportHeight());
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      dragSessionRef.current = null;
    }
  }, [enabled]);

  const maxHeightPx = computeComposerMaxHeight(viewportHeight, minHeightPx);
  const activeDragging = enabled && isDragging;
  const rawActiveHeight = (enabled ? dragHeightPx : null) ?? storedHeightPx;
  const effectiveCustomHeightPx =
    enabled && rawActiveHeight !== null
      ? clampComposerCustomHeight(rawActiveHeight, viewportHeight, minHeightPx)
      : null;

  const measureCurrentTextareaHeight = useCallback((): number => {
    const textarea = textareaRef.current;
    if (effectiveCustomHeightPx !== null) return effectiveCustomHeightPx;
    if (!textarea) return minHeightPx;
    const rectHeight = textarea.getBoundingClientRect().height;
    if (Number.isFinite(rectHeight) && rectHeight > 0) {
      return Math.max(minHeightPx, Math.round(rectHeight));
    }
    const inlineHeight = Number.parseFloat(textarea.style.height);
    if (Number.isFinite(inlineHeight) && inlineHeight > 0) {
      return Math.max(minHeightPx, Math.round(inlineHeight));
    }
    return minHeightPx;
  }, [effectiveCustomHeightPx, minHeightPx, textareaRef]);

  const resetHeight = useCallback(() => {
    dragSessionRef.current = null;
    setDragHeightPx(null);
    setIsDragging(false);
    setStoredHeightPx(null);
  }, [setStoredHeightPx]);

  const finishDrag = useCallback(
    (element: HTMLDivElement | null, pointerId: number, commit: boolean) => {
      const session = dragSessionRef.current;
      if (!session || session.pointerId !== pointerId) return;
      dragSessionRef.current = null;
      try {
        if (element?.hasPointerCapture?.(pointerId)) {
          element.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore browsers or jsdom without active pointer capture.
      }
      setIsDragging(false);
      setDragHeightPx(null);
      if (commit && session.moved) {
        setStoredHeightPx(
          clampComposerCustomHeight(
            session.currentHeight,
            readViewportHeight(),
            minHeightPx,
          ),
        );
      }
    },
    [minHeightPx, setStoredHeightPx],
  );

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (!enabled) return;
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.preventDefault();
      const startHeight = measureCurrentTextareaHeight();
      dragSessionRef.current = {
        currentHeight: startHeight,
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
      setIsDragging(true);
    },
    [enabled, measureCurrentTextareaHeight],
  );

  const onPointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const session = dragSessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      const deltaY = session.startY - event.clientY;
      if (!session.moved && Math.abs(deltaY) < DRAG_ACTIVATION_THRESHOLD_PX) {
        return;
      }
      session.moved = true;
      const nextHeight = clampComposerCustomHeight(
        session.startHeight + deltaY,
        readViewportHeight(),
        minHeightPx,
      );
      session.currentHeight = nextHeight;
      setDragHeightPx(nextHeight);
    },
    [minHeightPx],
  );

  const onPointerUp = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      finishDrag(event.currentTarget, event.pointerId, true);
    },
    [finishDrag],
  );

  const onPointerCancel = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      finishDrag(event.currentTarget, event.pointerId, false);
    },
    [finishDrag],
  );

  const onLostPointerCapture = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      finishDrag(event.currentTarget, event.pointerId, true);
    },
    [finishDrag],
  );

  const onDoubleClick = useCallback(() => {
    if (!enabled) return;
    resetHeight();
  }, [enabled, resetHeight]);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (!enabled) return;
      if (event.key === "ArrowUp") {
        event.preventDefault();
        const base = measureCurrentTextareaHeight();
        const next = clampComposerCustomHeight(
          base + COMPOSER_RESIZE_KEYBOARD_STEP_PX,
          readViewportHeight(),
          minHeightPx,
        );
        setStoredHeightPx(next);
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        const base = measureCurrentTextareaHeight();
        const next = clampComposerCustomHeight(
          base - COMPOSER_RESIZE_KEYBOARD_STEP_PX,
          readViewportHeight(),
          minHeightPx,
        );
        setStoredHeightPx(next);
        return;
      }
      if (event.key === "Home" || event.key === "Escape") {
        event.preventDefault();
        resetHeight();
      }
    },
    [
      enabled,
      measureCurrentTextareaHeight,
      minHeightPx,
      resetHeight,
      setStoredHeightPx,
    ],
  );

  return {
    effectiveCustomHeightPx,
    isDragging: activeDragging,
    maxHeightPx,
    minHeightPx,
    onDoubleClick,
    onKeyDown,
    onLostPointerCapture,
    onPointerCancel,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    resetHeight,
  };
}
