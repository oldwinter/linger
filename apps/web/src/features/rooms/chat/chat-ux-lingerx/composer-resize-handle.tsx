import type { RefObject } from "react";

import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { chatUxMessages as m } from "./chat-ux-lingerx.messages";
import { useComposerResizeDrag } from "./use-composer-resize-drag";
import type { ComposerResizeViewportState } from "./use-composer-resize";

/**
 * Unobtrusive top-edge drag grip mounted on the chat composer frame.
 * Reveals a subtle hairline pill on hover/focus/drag and resets to automatic
 * content height on double-click.
 */
export function ComposerResizeHandle({
  onSyncHighlightScroll,
  textareaRef,
  viewport,
}: {
  readonly onSyncHighlightScroll?: () => void;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly viewport: ComposerResizeViewportState;
}) {
  const t = useT();
  const resize = useComposerResizeDrag({
    canResize: viewport.canResize,
    customHeight: viewport.customHeight,
    dragHeight: viewport.dragHeight,
    isDragging: viewport.isDragging,
    maxHeight: viewport.maxHeight,
    onDragHeightChange: viewport.onDragHeightChange,
    onDraggingChange: viewport.onDraggingChange,
    onSyncHighlightScroll,
    resetHeight: viewport.resetHeight,
    textareaRef,
  });
  if (!viewport.canResize) return null;
  const hasCustomHeight = resize.customHeight !== null;
  const hint = hasCustomHeight
    ? t(m.resizeComposerResetHint)
    : t(m.resizeComposerHint);

  return (
    <div
      {...resize.handleProps}
      aria-label={t(m.resizeComposerAria)}
      className="group/resize absolute -top-2 inset-x-4 z-10 flex h-4 cursor-ns-resize touch-none items-center justify-center rounded-full focus-visible:outline-none"
      title={hint}
    >
      <span
        aria-hidden="true"
        className={cn(
          "block h-[3px] rounded-full transition-[width,background-color,opacity] duration-150 motion-reduce:transition-none",
          resize.isDragging
            ? "w-14 bg-app-focus opacity-100"
            : hasCustomHeight
              ? "w-10 bg-app-border-strong opacity-80 group-hover/resize:w-12 group-hover/resize:bg-app-muted group-focus-visible/resize:w-12 group-focus-visible/resize:bg-app-focus"
              : "w-9 bg-transparent opacity-0 group-hover/resize:w-12 group-hover/resize:bg-app-border-strong group-hover/resize:opacity-100 group-focus-visible/resize:w-12 group-focus-visible/resize:bg-app-focus group-focus-visible/resize:opacity-100",
        )}
      />
    </div>
  );
}
