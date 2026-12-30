import {
  type RefObject,
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";

import {
  computeEffectiveComposerMaxHeight,
  getRoomComposerAvailableHeightSnapshot,
  subscribeRoomComposerAvailableHeight,
} from "../composer-viewport-budget";
import {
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

function clampToBounds(
  height: number,
  minHeight: number,
  maxHeight: number,
): number {
  const rounded = Math.round(height);
  if (!Number.isFinite(rounded)) return minHeight;
  return Math.max(minHeight, Math.min(maxHeight, rounded));
}

/**
 * Viewport-aware committed composer height for `useMessageComposer`.
 * Owns the transient drag height so `useComposerTextarea` always applies
 * one shared effective height: viewport shrink/narrow clamps or resets it
 * immediately, and drag cancellation rolls back through the same path.
 */
export function useComposerResizeViewport(
  enabled: boolean,
  textareaRef?: RefObject<HTMLTextAreaElement | null>,
): ComposerResizeViewportState {
  const storedHeight = useComposerCustomHeight();
  const subscribeAvailable = useCallback(
    (listener: () => void) =>
      enabled ? subscribeRoomComposerAvailableHeight(listener) : () => {},
    [enabled],
  );
  const getAvailableSnapshot = useCallback(() => {
    if (!enabled) return null;
    if (textareaRef !== undefined) {
      return textareaRef.current
        ? getRoomComposerAvailableHeightSnapshot(textareaRef.current)
        : null;
    }
    return getRoomComposerAvailableHeightSnapshot();
  }, [enabled, textareaRef]);
  const roomAvailableHeight = useSyncExternalStore(
    subscribeAvailable,
    getAvailableSnapshot,
    () => null,
  );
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
    const visualViewport = window.visualViewport;
    visualViewport?.addEventListener("resize", syncViewport);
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
      visualViewport?.removeEventListener("resize", syncViewport);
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

  const effectiveMaxHeight = computeEffectiveComposerMaxHeight(
    viewportMaxHeight,
    roomAvailableHeight,
  );
  const effectiveMinHeight = Math.min(
    MIN_COMPOSER_RESIZE_HEIGHT,
    effectiveMaxHeight,
  );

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
        ? clampToBounds(dragHeight, effectiveMinHeight, effectiveMaxHeight)
        : storedHeight !== null
          ? clampToBounds(storedHeight, effectiveMinHeight, effectiveMaxHeight)
          : null,
    dragHeight,
    isDragging,
    maxHeight: effectiveMaxHeight,
    minHeight: effectiveMinHeight,
    onDragHeightChange: setDragHeight,
    onDraggingChange: setIsDragging,
    resetHeight,
  };
}
