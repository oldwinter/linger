import { useCallback, useEffect, useState } from "react";

import {
  clampComposerCustomHeight,
  computeMaxComposerHeight,
  isCoarseOrNarrowViewport,
  MIN_COMPOSER_RESIZE_HEIGHT,
  useComposerCustomHeight,
  writeComposerCustomHeight,
} from "./chat-ux-preferences";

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
